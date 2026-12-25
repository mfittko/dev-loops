import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  BLOCKED_ON,
  evaluatePrGateCoordination,
  PR_CHECKPOINT_ACTION,
  PR_CHECKPOINT,
  shouldGuardCopilotReviewRequest,
  ADR_TRIPWIRE_REMEDIES,
  buildAdrTripwireField,
  buildSizeBudgetField,
  isCleanDraftVerdict,
} from "../src/loop/pr-gate-coordination.mjs";
import { renderCliText } from "../src/loop/cli-command.mjs";
import { DISPOSITION, interpretLoopState, STATE } from "../src/loop/copilot-loop-state.mjs";
import { REGISTERED_ARTIFACT_PATHS, VIEWER_SOURCE_PATHS } from "../src/loop/ui-e2e-scoping.mjs";

// The UI-scoping registry is a frozen module constant (no repo file is read), and
// the evaluator takes no registry parameter, so the tests take their artifact
// paths from the exported registry instead of hard-coding a real deck name.
const REGISTERED_DECK = REGISTERED_ARTIFACT_PATHS.find((p) => p.startsWith("docs/presentations/") && p.endsWith(".html"));
assert.ok(REGISTERED_DECK, "the registry must list a docs/presentations deck");
assert.ok(VIEWER_SOURCE_PATHS[0], "the registry must list a viewer source path");

function gate({ visible = false, headSha = null, verdict = null, contractComplete = false } = {}) {
  return {
    visible,
    headSha,
    verdict,
    contractComplete,
  };
}

test("draft PR only allows mark-ready after current-head clean draft gate evidence", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.equal(result.draftGate.currentHead, true);
  assert.equal(result.draftGate.currentHeadClean, true);
});

test("#2456: draft-start keeps mark-ready and the Copilot request blocked until a clean current-head draft_gate verdict", () => {
  const draftAt = (draftGate, draftGateMarker, overrides = {}) => evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate,
    draftGateMarker,
    ...overrides,
  });
  const cleanAt = (headSha) => [
    gate({ visible: true, headSha, verdict: "clean" }),
    gate({ visible: true, headSha, verdict: "clean", contractComplete: true }),
  ];

  // No verdict, and a clean verdict at an older head: both enter draft_gate.
  for (const blocked of [draftAt(gate(), gate()), draftAt(...cleanAt("old1234"))]) {
    assert.equal(blocked.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
    assert.equal(blocked.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
    assert(blocked.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
    assert(blocked.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
    assert(!blocked.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  }

  // Clean verdict at the same current head: mark-ready is permitted.
  const clean = draftAt(...cleanAt("abc1234"));
  assert.equal(clean.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert(clean.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(!clean.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));

  // Once ready at that same head, the Copilot request is permitted.
  const ready = draftAt(...cleanAt("abc1234"), {
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    preApprovalGate: gate(),
    preApprovalGateMarker: gate(),
  });
  assert.equal(ready.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert(ready.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert(!ready.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
});

// ---------------------------------------------------------------------------
// ADR 0088: unresolvedGateThreadCount folds into draftGate.currentHeadClean —
// reconciling this detector's MARK_READY_FOR_REVIEW decision with
// detect-checkpoint-evidence.mjs's own unresolved-gate-authored-thread report
// for the same PR state (the previously deadlocked state).
// ---------------------------------------------------------------------------

test("#2381: a clean draft_gate marker with a dangling unresolvedGateThreadCount does NOT return mark_ready_for_review", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    // One dangling gate-authored thread (e.g. a judge-rejected
    // question close-gate-findings has not yet reject-closed) — the same
    // state detect-checkpoint-evidence.mjs's own unresolved-thread report
    // would refuse ready-for-review on.
    unresolvedGateThreadCount: 1,
  });

  // The marker verdict is already clean — re-running draft_gate (run_draft_gate)
  // can never clear a dangling thread, so this must name the real blocker
  // instead (markerCleanThreadsUnresolved / reply_resolve_review_threads),
  // never RUN_DRAFT_GATE.
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.FEEDBACK_RESOLUTION);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.equal(result.draftGate.currentHeadClean, false);
  assert.equal(result.draftGate.markerCleanThreadsUnresolved, true);
  // The reason text names "stop for the operator" as the remedy for an
  // unanswered question that cannot be answered — that escalation must be a
  // legal next action, not just prose with no sanctioned way to take it.
  assert.ok(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert.ok(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
});

test("#2381: a clean draft_gate marker with a dangling unresolvedGateThreadCount names the thread blocker even while CI is pending (the marker blocker is never masked by CI)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "pending",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    unresolvedGateThreadCount: 1,
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
});

test("issue 3868: a clean draft_gate marker with open gate threads names the same-head clean repost as agentRemedy", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo",
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    unresolvedGateThreadCount: 2,
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS, PR_CHECKPOINT_ACTION.REPORT_BLOCKED]);
  assert.match(result.agentRemedy.command, /gate upsert-verdict --repo owner\/repo --pr 10 --gate draft_gate --verdict clean --head-sha abc123456789 --findings-ledger .* --findings-summary '<text>'$/);
  assert.match(result.agentRemedy.summary, /judged findings log of this head for the draft_gate \(written by write-gate-findings-log with --judge-verdict\)/);
  assert.match(result.reason, /same-head clean gate verdict repost/);
  assert.match(result.reason, /report blocked for an operator decision/);
  assert.match(result.reason, /threads order/);
  assert.doesNotMatch(result.reason, /close-gate-findings/);
});

// GATE-EXEC-LIGHT-ESCALATION: a gate:full label invalidates an inline verdict.
const cleanComment = () => gate({ visible: true, headSha: "abc1234", verdict: "clean" });
const cleanMarker = () => gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true });
const draftVerdictInput = (extra = {}) => ({
  repo: "owner/repo",
  pr: 12,
  currentHeadSha: "abc123456789",
  prDraft: true,
  lifecycleState: STATE.PR_DRAFT,
  loopDisposition: DISPOSITION.ACTION_REQUIRED,
  ciStatus: "success",
  draftGate: cleanComment(),
  draftGateMarker: cleanMarker(),
  ...extra,
});
const readyVerdictInput = (extra = {}) => draftVerdictInput({
  prDraft: false,
  lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
  sameHeadCleanConverged: true,
  preApprovalGate: cleanComment(),
  preApprovalGateMarker: cleanMarker(),
  ...extra,
});

test("gate:full: a draft PR with an invalidated inline draft_gate verdict runs the draft gate again", () => {
  const result = evaluatePrGateCoordination(draftVerdictInput({ gateFullInvalidated: ["draft_gate"] }));
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("gate:full: a ready PR with an invalidated inline pre_approval_gate verdict runs the pre-approval gate again", () => {
  const result = evaluatePrGateCoordination(readyVerdictInput({ gateFullInvalidated: ["pre_approval_gate"] }));
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
});

test("gate:full: a ready PR with an invalidated draft_gate verdict converts to draft, then runs the draft gate", () => {
  // The invalidated list holds only a verdict at the current head, or one carried or converged to it.
  const input = readyVerdictInput({ gateFullInvalidated: ["draft_gate"] });
  const result = evaluatePrGateCoordination(input);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.agentRemedy.command, "node <dev-loops-package-root>/cli/index.mjs pr convert-to-draft --repo owner/repo --pr 12");
  assert.match(result.reason, /gate:full/);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  const converted = evaluatePrGateCoordination({ ...input, prDraft: true, lifecycleState: STATE.PR_DRAFT });
  assert.equal(converted.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
});

test("gate:full: an invalidated pre_approval_gate verdict with only gate threads open closes them first, then runs the gate", () => {
  const input = readyVerdictInput({ gateFullInvalidated: ["pre_approval_gate"], unresolvedThreadCount: 2, unresolvedGateThreadCount: 2 });
  const result = evaluatePrGateCoordination(input);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.match(result.agentRemedy.command, /gate upsert-verdict .*--gate pre_approval_gate --verdict clean/);
  const closed = evaluatePrGateCoordination({ ...input, unresolvedThreadCount: 0, unresolvedGateThreadCount: 0 });
  assert.equal(closed.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
});

test("gate:full: an invalidated draft_gate on a ready PR without a repo names the operator", () => {
  const result = evaluatePrGateCoordination(readyVerdictInput({ repo: null, gateFullInvalidated: ["draft_gate"] }));
  assert.equal(result.blockedOn, "operator_decision");
  assert.equal(result.agentRemedy, undefined);
});

test("gate:full: an empty or absent gateFullInvalidated leaves routing unchanged", () => {
  for (const extra of [{}, { gateFullInvalidated: [] }]) {
    assert.equal(evaluatePrGateCoordination(draftVerdictInput(extra)).nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
    assert.equal(evaluatePrGateCoordination(readyVerdictInput(extra)).nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  }
});

function preApprovalCleanReady(overrides = {}) {
  return evaluatePrGateCoordination({
    repo: "owner/repo",
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.UNRESOLVED_FEEDBACK_PRESENT,
    loopDisposition: DISPOSITION.UNRESOLVED_FEEDBACK,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    unresolvedThreadCount: 2,
    unresolvedGateThreadCount: 2,
    ...overrides,
  });
}

test("issue 3868: a ready PR with a clean pre_approval_gate marker and only gate threads open names the same-head clean repost", () => {
  const result = preApprovalCleanReady();

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS, PR_CHECKPOINT_ACTION.REPORT_BLOCKED]);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.agentRemedy.command, /gate upsert-verdict --repo owner\/repo --pr 11 --gate pre_approval_gate --verdict clean --head-sha abc123456789 --findings-ledger .* --findings-summary '<text>'$/);
  assert.match(result.reason, /same-head clean gate verdict repost/);
  assert.match(result.reason, /the repost leaves open goes to the fixer in a threads order/);
  assert.doesNotMatch(result.reason, /close-gate-findings/);
});

test("issue 3868: at the Copilot round cap the same-head close route still takes precedence over address_review_feedback", () => {
  const result = preApprovalCleanReady({ lifecycleState: STATE.ROUND_CAP_REACHED, copilotReviewRoundCount: 3, maxCopilotRounds: 2 });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS, PR_CHECKPOINT_ACTION.REPORT_BLOCKED]);
  assert.match(result.agentRemedy.command, /gate upsert-verdict --repo owner\/repo --pr 11 --gate pre_approval_gate --verdict clean --head-sha abc123456789 /);
});

test("issue 3868: a ready PR with any non-gate thread open keeps address_review_feedback", () => {
  for (const overrides of [{ unresolvedThreadCount: 3 }, { unresolvedGateThreadCount: 0 }, { unresolvedGateThreadCount: -1 }]) {
    const result = preApprovalCleanReady(overrides);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  }
  const notClean = preApprovalCleanReady({ preApprovalGate: gate(), preApprovalGateMarker: gate() });
  assert.equal(notClean.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
});

test("#2381: unresolvedGateThreadCount: 0 still allows mark_ready_for_review (positive counterpart)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    unresolvedGateThreadCount: 0,
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert.equal(result.draftGate.currentHeadClean, true);
});

// -1 (thread state unreadable) gets its OWN reason — distinct from a real
// dangling thread (markerCleanThreadsUnresolved above), which would
// misleadingly name "resolve the thread" when there is no known thread to
// resolve. mark_ready_for_review stays forbidden either way.
test("#2381: unresolvedGateThreadCount: -1 names the unreadable-state reason, distinct from a real dangling thread", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    unresolvedGateThreadCount: -1,
  });

  assert.equal(result.draftGate.markerCleanThreadsUnresolved, false);
  assert.equal(result.draftGate.markerCleanThreadStateUnreadable, true);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /could not read review-thread state; re-run when API connectivity is restored/);
});

// toGateStatus is a public core export; a malformed unresolvedGateThreadCount
// (NaN, a float, a string) from a future caller must fail closed the same as
// -1, never fail open by treating it as "no signal" (currentHeadClean=true).
test("#2381: a malformed unresolvedGateThreadCount (NaN, float, string) fails closed like -1, never treated as absent", () => {
  for (const malformed of [Number.NaN, 1.5, "1"]) {
    const result = evaluatePrGateCoordination({
      pr: 10,
      currentHeadSha: "abc123456789",
      prDraft: true,
      lifecycleState: STATE.PR_DRAFT,
      loopDisposition: DISPOSITION.ACTION_REQUIRED,
      draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
      draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
      unresolvedGateThreadCount: malformed,
    });

    assert.equal(result.draftGate.currentHeadClean, false, `malformed value ${String(malformed)} must not read as clean`);
    assert.equal(result.draftGate.markerCleanThreadStateUnreadable, true);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  }
});

test("#2381: unresolvedGateThreadCount never affects preApprovalGate.currentHeadClean (draftGate-only guard)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "none",
    unresolvedThreadCount: 0,
    ciStatus: "success",
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 3,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    // unresolvedGateThreadCount is fed ONLY into draftGate's own toGateStatus
    // call — a non-zero value here must never leak into preApprovalGate's
    // currentHeadClean, which never receives this signal.
    unresolvedGateThreadCount: 1,
  });

  assert.equal(result.draftGate.currentHeadClean, false);
  assert.equal(result.preApprovalGate.currentHeadClean, true);
});

test("draft PR waits for CI before allowing draft gate when requireCi is enabled", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.PENDING,
    ciStatus: "pending",
    draftGateRequireCi: true,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.WAIT_FOR_CI));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.match(result.reason, /requires green current-head CI before entering `draft_gate`/i);
});

test("draft PR allows draft gate without green CI when requireCi is disabled", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "pending",
    draftGateRequireCi: false,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
});

test("draft PR forbids mark-ready until current-head clean draft gate evidence exists", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "old1111", verdict: "clean" }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("draft PR rejects pre_approval_gate entry — must pass draft gate before pre-approval", () => {
  // A draft PR with no draft-gate evidence at all must forbid pre_approval_gate.
  const result = evaluatePrGateCoordination({
    pr: 543,
    currentHeadSha: "f7a611b723",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(
    result.reason,
    /`draft_gate` is now the legal gate boundary before `node <dev-loops-package-root>\/cli\/index\.mjs pr ready-for-review`/i,
  );
  // Mark-ready is also forbidden (no current-head clean draft gate evidence yet).
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("stale gate markers do not report current-head contract completeness", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "def56789abcdef",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "c94679e", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "c94679e", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.draftGate.currentHead, false);
  assert.equal(result.draftGate.contractComplete, false);
  assert.equal(result.draftGate.currentHeadClean, false);
});

test("non-draft PR with clean draft gate on a different head proceeds to post-draft flow (one-time boundary)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "def56789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "c94679e", verdict: "clean" }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert.equal(result.draftGate.visible, true);
  assert.equal(result.draftGate.currentHead, false);
  assert.equal(result.draftGate.cleanEvidenceExists, true);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("ready non-draft PR with current-head clean draft gate evidence requests Copilot review next", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "def56789abcdef",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "def5678", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "def5678", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.equal(result.draftGate.currentHeadClean, true);
});

test("waiting_for_ci recommends a dedicated wait-for-ci action", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "def56789abcdef",
    prDraft: false,
    lifecycleState: STATE.WAITING_FOR_CI,
    loopDisposition: DISPOSITION.PENDING,
    draftGate: gate({ visible: true, headSha: "def5678", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "def5678", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.WAIT_FOR_CI));
  assert.match(result.reason, /waiting on current-head CI/i);
});

test("clean settled current-head review opens the pre-approval gate window", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// Issue #1190: gate-ENTRY re-check. Even when the caller asserts convergence
// (sameHeadCleanConverged: true, the same fixture as the test above), an
// independent, outstanding Copilot review request on the current head must
// refuse pre_approval_gate entry outright — the same predicate that
// previously only fired at verdict-post time (upsert-checkpoint-verdict.mjs)
// now also fires here, before any reviewer fan-out spends tokens.
test("#1190: outstanding Copilot review request refuses pre_approval_gate entry even when the caller "
  + "claims sameHeadCleanConverged", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "requested",
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /outstanding/i);
  // Bypass regression: the synthesized wait result must forbid the FULL
  // postDraftForbidden set — dropping run_draft_gate here would let
  // upsert-checkpoint-verdict post a draft_gate verdict on a non-draft PR
  // (gate=draft_gate, no clean draft evidence, outstanding request) where the
  // replaced boundary result would have refused it.
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  // Shape consistency with sibling wait-state results.
  assert.equal(result.copilotReviewRoundCount, 0);
});

test("#1190: already-requested Copilot review also refuses pre_approval_gate entry", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "already-requested",
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("#1190: round-cap clean fallback with a lingering review request still permits pre_approval_gate "
  + "entry (no re-introduction of the #896 infinite-wait dead-end)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    ciStatus: "success",
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 3,
    // Past the cap this lingering request is for a round that can never come;
    // the entry guard must NOT treat it as unsettled (#896/#848 exemption).
    copilotReviewRequestStatus: "requested",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("#1190: at the cap, significant post-convergence changes re-arm the outstanding-review entry guard "
  + "(clean-fallback exemption does not apply when a new cycle is required)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    ciStatus: "success",
    sameHeadCleanConverged: true,
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 3,
    copilotReviewRequestStatus: "requested",
    postConvergenceSignificantChange: true,
    preApprovalGate: gate({ visible: false }),
  });

  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("#1190: internal_only reviewMode is exempt from the outstanding-review entry guard (#1210 lightweight cap)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "requested",
    reviewMode: "internal_only",
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("#1190: maxCopilotRounds: 0 (Copilot review disabled) is exempt from the outstanding-review entry guard", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "requested",
    maxCopilotRounds: 0,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// #2146: the pre_approval Copilot round must be genuinely driven when Copilot
// is enabled — a clean pre_approval verdict can no longer ride on a lifecycle
// label that grants entry while NO Copilot round was ever requested or received
// for the current head. The independent gate-ENTRY re-check now fails closed on
// the absent / never-driven case (status "none", zero completed rounds, no clean
// same-head review), not only the outstanding-request case (#1190). A
// grant-y lifecycleState (e.g. a stale/racy low_signal_converged label with
// zero rounds) is the exact bypass this closes.
test("#2146: absent/never-driven Copilot round refuses pre_approval_gate entry even when the caller "
  + "claims a converged lifecycleState", () => {
  const result = evaluatePrGateCoordination({
    pr: 2146,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    // low_signal_converged would grant RUN_PRE_APPROVAL_GATE, but with zero
    // completed rounds it is unreachable through the real interpreter — a
    // stale/injected label the entry guard must not trust.
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    sameHeadCleanConverged: false,
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 0,
    maxCopilotRounds: 2,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  // Nothing is in flight to wait for, so the loop must request a round first.
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /2146/);
  // Same full postDraftForbidden set as the #1190 wait shape — a draft_gate/
  // final-approval verdict must not slip through on a non-draft PR.
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
});

test("#2146: a clean same-head submitted Copilot review (incl. GitHub auto-review) still satisfies "
  + "convergence — no redundant re-request forced", () => {
  // The #2144 shape: sameHeadCleanConverged (a clean submitted review on THIS
  // head), reconciled request status "none", zero explicit rounds driven.
  const result = evaluatePrGateCoordination({
    pr: 2144,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 0,
    maxCopilotRounds: 2,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("#2146: a current-head Copilot review is a driven round — low-signal convergence with a "
  + "current-head review still permits pre_approval_gate entry", () => {
  // low_signal_converged with a review ON THE CURRENT HEAD DID drive a round for
  // the head under review, so it is not the never-driven case and must not regress.
  const result = evaluatePrGateCoordination({
    pr: 2146,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    sameHeadCleanConverged: false,
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5,
    copilotReviewOnCurrentHead: true,
    maxCopilotRounds: 10,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// A positive across-PR copilotReviewRoundCount is NOT proof of a round on the
// CURRENT head: the interpreter can reach low_signal_converged with rounds on a
// PRIOR head and copilotReviewOnCurrentHead false (see
// copilot-loop-state.test.mjs "suppresses when lastCopilotRoundMaxSignal is low").
// Keying the exemption on the raw count would permit pre_approval on a new head
// that carries no Copilot review — the exact bypass #2146 closes. The guard keys
// on current-head evidence, so this fails closed.
test("#2146: prior-head rounds with no current-head review fail closed at pre_approval entry", () => {
  const result = evaluatePrGateCoordination({
    pr: 2146,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    sameHeadCleanConverged: false,
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5, // rounds happened — but on a PRIOR head
    copilotReviewOnCurrentHead: false, // the current head carries no review
    maxCopilotRounds: 10, // cap NOT reached, so no round-cap fallback exemption
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /2146/);
});

test("#2146: an operator-verified post-convergence suppression exempts the absent/never-driven guard "
  + "(head advanced past a converged review, pure doc/prose bump)", () => {
  // withdraw-copilot-review-request records that the current-head delta is a pure
  // doc/prose bump, so the prior converged review stands for this head even though
  // copilotReviewOnCurrentHead is false. The core grants pre_approval on the same
  // basis; the guard must not override it.
  const result = evaluatePrGateCoordination({
    pr: 2146,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: false,
    copilotReviewOnCurrentHead: false,
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 10,
    postConvergenceReviewSuppressed: true,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("#2146: maxCopilotRounds: 0 (Copilot disabled) is exempt from the absent/never-driven entry guard", () => {
  const result = evaluatePrGateCoordination({
    pr: 2146,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    sameHeadCleanConverged: false,
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 0,
    maxCopilotRounds: 0,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// The independent entry guard must not trust the caller's status string: a
// non-canonical / unknown value (here an empty string, which is `typeof
// "string"` and so bypasses the "none" default) with a grant-y lifecycleState
// and zero driven rounds must fail CLOSED, not slip through a "none"-only check.
// Locks the fail-closed direction so a refactor back to `status === "none"`
// (which would fail open here) is caught.
test("#2146: a non-canonical/unknown request status with no driven round fails closed at entry", () => {
  for (const status of ["", "unavailable", "failed", "bogus"]) {
    const result = evaluatePrGateCoordination({
      pr: 2146,
      currentHeadSha: "fedcba987654",
      prDraft: false,
      lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
      sameHeadCleanConverged: false,
      copilotReviewRequestStatus: status,
      copilotReviewRoundCount: 0,
      maxCopilotRounds: 2,
      ciStatus: "success",
      draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
      draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
      preApprovalGate: gate({ visible: false }),
    });
    assert(
      result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE),
      `status ${JSON.stringify(status)} must fail closed at pre_approval entry`,
    );
    assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  }
});

test("issue 1771: internal_only READY_TO_REREQUEST_REVIEW with no Copilot convergence point still enters pre-approval directly", () => {
  // The suppression signal (handoff: run pre_approval_gate directly) and the
  // gate-boundary evaluator must agree. Before the fix this combination —
  // internal_only, but sameHeadCleanConverged false and no round cap — forced a
  // REREQUEST_COPILOT_REVIEW for a convergence point that will never exist,
  // which the verdict poster then refused as an illegal transition.
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: false,
    copilotReviewRequestStatus: "requested",
    reviewMode: "internal_only",
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
});

test("issue 1771 non-goal: a non-suppressed external-review PR in the same no-convergence state still re-requests Copilot, and the refusal names the propagation wait", () => {
  // Same lifecycle state and missing convergence point, but reviewMode is null
  // (a normal external-review PR). The guard is unchanged for it: it must still
  // re-request Copilot, never skip to pre-approval. The refusal reason names the
  // just-landed-round propagation wait (AC3's "names the propagation wait").
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: false,
    copilotReviewRequestStatus: "requested",
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /may not be visible to the evaluator yet|propagation wait/i);
});

test("draft gate with crediblyGreen CI routes to WAIT_FOR_CI — unconfirmed CI is not a hard block", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "crediblyGreen",
    draftGate: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.match(result.reason, /so wait for CI to settle green/i);
});

test("crediblyGreen CI blocks pre-approval progression — CI must be confirmed before gate entry", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "crediblyGreen",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /unconfirmed/i);
});
test("ciStatus failure blocks READY_TO_REREQUEST_REVIEW — primary issue-#552 scenario", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "failure",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /failing/i);
});

test("round-cap exhaustion opens the pre-approval gate window even without a current-head Copilot rereview", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.lifecycleState, STATE.READY_TO_REREQUEST_REVIEW);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.equal(result.gateEvidenceNote, "Copilot review rounds exhausted (5/5); current head has zero unresolved threads and green CI, so pre_approval_gate fallback is allowed without another Copilot re-request.");
  assert.match(result.reason, /round limit/i);
  assert.match(result.reason, /pre_approval_gate/i);
});

test("a one-round cap opens the pre-approval gate window after the first Copilot round", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 1,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.match(result.gateEvidenceNote, /\(1\/1\)/);
});

// #1472: this is the SAME reachable branch as the test above (READY_TO_REREQUEST_REVIEW
// at the round cap, PRE_APPROVAL_GATE_WINDOW) — the only difference is
// preApprovalRequireCi:false with a failing CI. Before this fix,
// buildRoundExhaustionGateEvidenceNote's two pre-existing call sites omitted
// ciStatus/preApprovalRequireCi, so both the gateEvidenceNote and the reason
// string claimed "green or credibly green CI" / "green CI" for a head whose
// CI is literally failing. Pins the honest wording on the production path
// real callers actually take (not just the new, narrower ROUND_CAP_REACHED branch).
test("round-cap exhaustion with requireCi:false and failing CI does not claim green CI (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    sameHeadCleanConverged: false,
    ciStatus: "failure",
    preApprovalRequireCi: false,
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.doesNotMatch(result.reason, /green CI/i);
  assert.match(result.reason, /CI not required by config/i);
  assert.doesNotMatch(result.gateEvidenceNote, /green CI/i);
  assert.match(result.gateEvidenceNote, /CI not required by config/i);
});

// #1387: at ROUND_CAP_CLEAN_FALLBACK, a post-convergence significant change must
// NOT force rerequest_copilot_review — the round cap makes that rerequest
// impossible (request-copilot-review.mjs suppresses it), so the only allowed
// action would be a dead end. The pre_approval_gate fan-out reviews the
// current post-cap head, which IS the review of the significant change —
// matching detect-copilot-loop-state's own ROUND_CAP_CLEAN_FALLBACK nextAction.
test("post-convergence significant change at the round cap allows pre_approval_gate instead of an impossible rerequest (#1387)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    postConvergenceSignificantChange: true,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  // The impossible rerequest must never be offered — the round cap forbids it.
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
});

// #1387: below the cap, a not-yet-settled review cycle (e.g. a significant
// post-convergence change landed on a newer head) still reopens a new Copilot
// cycle (no regression) — a rerequest is always POSSIBLE below the cap, so
// only AT the cap (where it is impossible) does the routing change.
test("post-convergence significant change below the round cap still reopens a new Copilot cycle (#1387 no regression)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 5,
    postConvergenceSignificantChange: true,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// #896: a post-cap commit leaves the head unreviewed by Copilot. The interpreter
// resolves ROUND_CAP_CLEAN_FALLBACK (clean threads + green CI at the cap), and the
// coordinator must route that to the pre_approval_gate — which reviews the post-cap
// head itself (#848) — NOT dead-end at a rerequest the round cap forbids.
test("round_cap_clean_fallback routes a post-cap clean head to pre_approval_gate, not a rerequest dead-end (#896)", () => {
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    // post-cap head Copilot never reviewed → not same-head-clean-converged
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    // draft_gate evidence on an earlier head (round-cap clean fallback is the
    // draft-gate equivalent, #587); pre_approval not yet run on the new head.
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.lifecycleState, STATE.ROUND_CAP_CLEAN_FALLBACK);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  // The round cap forbids any further Copilot (re-)request from this state.
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert.equal(result.draftGateAlreadySatisfied, true);
  assert.match(result.reason, /round limit is exhausted/i);
  assert.match(result.reason, /pre_approval_gate/i);
});

// #1472: same reachable branch as the test above (ROUND_CAP_CLEAN_FALLBACK,
// PRE_APPROVAL_GATE_WINDOW) with preApprovalRequireCi:false and a failing CI.
// buildRoundExhaustionGateEvidenceNote's call site here (and the sibling reason
// string) omitted ciStatus/preApprovalRequireCi before this fix, so a failing
// head still got told its CI was "green" in both the gateEvidenceNote and the
// reason posted to the gate comment — the exact false claim this PR set out
// to remove, but only fixed (pre-fix) on an interpreter-unreachable branch.
test("round_cap_clean_fallback with requireCi:false and failing CI does not claim green CI (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: false,
    ciStatus: "failure",
    preApprovalRequireCi: false,
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.doesNotMatch(result.reason, /green CI/i);
  assert.match(result.reason, /CI not required by config/i);
  assert.doesNotMatch(result.gateEvidenceNote, /green CI/i);
  assert.match(result.gateEvidenceNote, /CI not required by config/i);
});

// #579 (gate review): a round-cap clean fallback with a clean current-head
// pre_approval_gate but NO clean draft_gate evidence must reconcile the draft
// gate, NOT jump to final approval. The detect-pr-gate-coordination-state #579
// post-pass unconditionally downgrades FINAL_APPROVAL_READY → DRAFT_GATE_NEEDED
// when draftGate.cleanEvidenceExists is false (no ROUND_CAP_CLEAN_FALLBACK
// exemption), so the core handler must agree to avoid a dead branch.
test("round_cap_clean_fallback with clean pre_approval but no draft_gate evidence reconciles the draft gate (#579 gate review)", () => {
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "ef84bca2", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "ef84bca2", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.loopDisposition, DISPOSITION.ACTION_REQUIRED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert.match(result.reason, /no gate exemptions, #579/i);
});

test("round_cap_clean_fallback with clean current-head pre_approval AND clean draft_gate evidence reaches final approval (#896)", () => {
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: false,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    // clean draft_gate evidence on an earlier head satisfies the draft gate
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "ef84bca2", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "ef84bca2", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert.equal(result.draftGate.cleanEvidenceExists, true);
  assert.equal(result.draftGateAlreadySatisfied, true);
  assert.match(result.reason, /round-cap clean fallback/i);
});

test("round_cap_clean_fallback still blocks on failing CI — genuinely-blocked states hold (#896)", () => {
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: false,
    ciStatus: "failure",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// #1371 re-verify: crediblyGreen is never accepted unconditionally — the
// round-cap clean fallback rejects it identically to a real CI failure
// (fail-closed), same as every other post-draft boundary.
test("round_cap_clean_fallback blocks on crediblyGreen CI — unconfirmed CI is never accepted (#1371)", () => {
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: false,
    ciStatus: "crediblyGreen",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /unconfirmed/i);
});

test("interpreter-derived round_cap_clean_fallback with crediblyGreen CI names the wait-pr-checks remedy (GATE-EXEC-ROUND-CAP-THREAD-ROUTE)", () => {
  const interpretation = interpretLoopState({
    prExists: true,
    prNumber: 892,
    copilotReviewRequestStatus: "none",
    copilotReviewPresent: true,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 2,
    ciStatus: "crediblyGreen",
  }, { maxCopilotRounds: 2 });
  assert.equal(interpretation.state, STATE.ROUND_CAP_CLEAN_FALLBACK);
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: interpretation.state,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    ciStatus: "crediblyGreen",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /wait-pr-checks\.mjs/);
  assert.match(result.reason, /ef84bca2deadbeef/);
});

test("interpreter-derived round_cap_clean_fallback with failing CI names the failing-CI remedy (GATE-EXEC-ROUND-CAP-THREAD-ROUTE)", () => {
  const interpretation = interpretLoopState({
    prExists: true,
    prNumber: 892,
    copilotReviewRequestStatus: "none",
    copilotReviewPresent: true,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 2,
    ciStatus: "failure",
  }, { maxCopilotRounds: 2 });
  assert.equal(interpretation.state, STATE.ROUND_CAP_REACHED);
  const result = evaluatePrGateCoordination({
    pr: 892,
    currentHeadSha: "ef84bca2deadbeef",
    prDraft: false,
    lifecycleState: interpretation.state,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    ciStatus: "failure",
    copilotReviewRoundCount: 2,
    copilotConvergenceOk: true,
    unresolvedThreadCount: 0,
    copilotReviewOnCurrentHead: true,
    maxCopilotRounds: 2,
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /failing CI/i);
  assert.match(result.reason, /round_cap_reached/);
  assert.match(result.reason, /2\/2/);
  assert.match(result.reason, /ef84bca2deadbeef/);
  assert.match(result.reason, /fix the failing required check/);
});

// #896: the formal-request guard must not fire for a round-cap clean fallback —
// a post-cap clean head Copilot will not re-review. sameHeadCleanConverged is false
// here (Copilot did not review THIS head), so the pre-#896 escape would not apply;
// the explicit roundCapCleanFallback signal carries it.
test("guard returns false for round-cap clean fallback even without same-head clean converged (#896)", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    roundCapCleanFallback: true,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), false);
});

test("guard does not suppress formal-request checks when significant post-convergence changes require a new cycle", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    roundCapCleanFallback: true,
    postConvergenceSignificantChange: true,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), true);
});

// Guard backward-compat: without the roundCapCleanFallback signal and without
// same-head clean convergence, the guard still fires at the cap (a not-clean cap
// head must still get a formal request path; #896 must not blanket-disable it).
test("guard still fires at the cap without a clean-fallback signal (#896 backward compat)", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    roundCapCleanFallback: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), true);
});

// Parity (#1126): copilot-pr-handoff.mjs enforces the round cap by calling
// interpretLoopState; detect-pr-gate-coordination-state.mjs enforces it by
// calling evaluatePrGateCoordination. Both must reach the shared
// isCopilotRoundCapReached predicate (via copilot-loop-state.mjs) for the same
// PR facts and agree on whether a Copilot re-request may be offered — the
// coordination-state detector must never advertise `rerequest_copilot_review`
// once the handoff would refuse it.
test("interpretLoopState (handoff) and evaluatePrGateCoordination (coordination-state) agree at the round-cap boundary — no rerequest offered (#1126)", () => {
  const refinementConfig = { maxCopilotRounds: 2 };
  const snapshot = {
    prExists: true,
    prNumber: 500,
    copilotReviewRequestStatus: "none",
    copilotReviewPresent: true,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 2, // == maxCopilotRounds: exactly at the cap
    ciStatus: "success",
  };

  // copilot-pr-handoff.mjs's path.
  const handoffInterpretation = interpretLoopState(snapshot, refinementConfig);
  assert.equal(handoffInterpretation.state, STATE.ROUND_CAP_CLEAN_FALLBACK);
  assert.equal(handoffInterpretation.roundCapCleanEligible, true);

  // detect-pr-gate-coordination-state.mjs's path, fed the same lifecycle state
  // and round-count/cap inputs it would derive from the same PR facts.
  const gateResult = evaluatePrGateCoordination({
    pr: 500,
    currentHeadSha: "deadbeefcafe",
    prDraft: false,
    lifecycleState: handoffInterpretation.state,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: handoffInterpretation.sameHeadCleanConverged,
    ciStatus: snapshot.ciStatus,
    copilotReviewRoundCount: snapshot.copilotReviewRoundCount,
    maxCopilotRounds: refinementConfig.maxCopilotRounds,
    draftGate: gate({ visible: true, headSha: "deadbeef", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbeef", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.notEqual(gateResult.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  assert(!gateResult.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert(gateResult.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
});

test("interpretLoopState (handoff) and evaluatePrGateCoordination (coordination-state) agree below the round cap — rerequest_copilot_review is still allowed (#1126, no regression)", () => {
  const refinementConfig = { maxCopilotRounds: 2 };
  const snapshot = {
    prExists: true,
    prNumber: 501,
    copilotReviewRequestStatus: "none",
    copilotReviewPresent: true,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 1, // below maxCopilotRounds: cap not reached
    ciStatus: "success",
  };

  const handoffInterpretation = interpretLoopState(snapshot, refinementConfig);
  assert.equal(handoffInterpretation.state, STATE.READY_TO_REREQUEST_REVIEW);
  assert.equal(handoffInterpretation.autoRerequestEligible, true);

  const gateResult = evaluatePrGateCoordination({
    pr: 501,
    currentHeadSha: "cafedeadbeef",
    prDraft: false,
    lifecycleState: handoffInterpretation.state,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    sameHeadCleanConverged: handoffInterpretation.sameHeadCleanConverged,
    ciStatus: snapshot.ciStatus,
    copilotReviewRoundCount: snapshot.copilotReviewRoundCount,
    maxCopilotRounds: refinementConfig.maxCopilotRounds,
    draftGate: gate({ visible: true, headSha: "cafedead", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "cafedead", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(gateResult.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  assert(gateResult.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert(!gateResult.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
});

// #1387 (supersedes the prior #1103/#1126 expectation): at the cap WITH a
// significant post-convergence change, the round cap makes a fresh Copilot
// cycle impossible (request-copilot-review.mjs suppresses the re-request), so
// detect-copilot-loop-state's own ROUND_CAP_CLEAN_FALLBACK nextAction says
// "continue to pre_approval_gate instead of re-requesting Copilot review" —
// evaluatePrGateCoordination must agree, not offer the one impossible action
// while forbidding the one loop-state says to take.
test("interpretLoopState (handoff baseline) and evaluatePrGateCoordination (detect) agree at the cap WITH a significant post-convergence change — pre_approval_gate, not an impossible rerequest (#1387)", () => {
  const refinementConfig = { maxCopilotRounds: 2 };
  const snapshot = {
    prExists: true,
    prNumber: 502,
    copilotReviewRequestStatus: "none",
    copilotReviewPresent: true,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 2, // == cap
    ciStatus: "success",
  };

  // Same clean-fallback baseline both scripts derive from the snapshot.
  const handoffInterpretation = interpretLoopState(snapshot, refinementConfig);
  assert.equal(handoffInterpretation.state, STATE.ROUND_CAP_CLEAN_FALLBACK);
  assert.match(handoffInterpretation.nextAction, /continue to pre_approval_gate instead of re-requesting/i);

  // detect's path with the shared significant-change signal = true.
  const gateResult = evaluatePrGateCoordination({
    pr: 502,
    currentHeadSha: "beefcafedead",
    prDraft: false,
    lifecycleState: handoffInterpretation.state,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: handoffInterpretation.sameHeadCleanConverged,
    ciStatus: snapshot.ciStatus,
    copilotReviewRoundCount: snapshot.copilotReviewRoundCount,
    maxCopilotRounds: refinementConfig.maxCopilotRounds,
    postConvergenceSignificantChange: true,
    draftGate: gate({ visible: true, headSha: "beefcafe", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "beefcafe", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  // The two detectors must agree: neither dead-ends on the impossible rerequest.
  assert.equal(gateResult.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(gateResult.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!gateResult.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!gateResult.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
});

// Parity (#1165 — in-flight-rerequest race): the SAME snapshot at the cap, clean,
// but with a Copilot review REQUESTED and pending on the CURRENT head (a
// --force-rerequest in flight) plus a significant post-convergence change. Both
// authorities must gate pre_approval_gate until the fresh review lands. This is
// the independent unsettled-review-entry guard (#1190) — orthogonal to #1387's
// round-cap routing fix: an outstanding request on the CURRENT head still
// refuses pre_approval_gate even though the round-cap-clean-fallback branch
// itself now allows it for a significant change with no outstanding request.
//
// Note the interpreter (handoff's base) deliberately routes a pending at-cap
// request to ROUND_CAP_CLEAN_FALLBACK — it cannot see significance (that needs gh
// compare I/O). copilot-pr-handoff.mjs therefore flips this to
// waiting_for_copilot_review when a review is pending on the current head (proven
// by the "in-flight force-rerequest" integration tests). detect's evaluator, fed
// the outstanding copilotReviewRequestStatus, waits for the pending review here.
// Both gate pre-approval — no divergence.
test("interpretLoopState (handoff) and evaluatePrGateCoordination (detect) both gate pre_approval with a pending review + significant change at the cap (#1165)", () => {
  const refinementConfig = { maxCopilotRounds: 2 };
  const snapshot = {
    prExists: true,
    prNumber: 503,
    // Force-rerequest in flight: Copilot review is requested and pending on the current head.
    copilotReviewRequestStatus: "requested",
    copilotReviewPresent: true,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 2, // == cap
    ciStatus: "success",
  };

  // handoff's base interpretation: the interpreter ignores the pending at-cap
  // request and resolves the clean fallback. runHandoff flips this to
  // waiting_for_copilot_review (integration tests) so it never proceeds.
  const handoffInterpretation = interpretLoopState(snapshot, refinementConfig);
  assert.equal(handoffInterpretation.state, STATE.ROUND_CAP_CLEAN_FALLBACK);

  // detect's path with the shared significant-change signal = true AND the
  // outstanding review-request status wired through (the independent #1190
  // gate-entry re-check reads this directly, not derived from lifecycleState).
  const gateResult = evaluatePrGateCoordination({
    pr: 503,
    currentHeadSha: "cafef00dbeef",
    prDraft: false,
    lifecycleState: handoffInterpretation.state,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: handoffInterpretation.sameHeadCleanConverged,
    ciStatus: snapshot.ciStatus,
    copilotReviewRoundCount: snapshot.copilotReviewRoundCount,
    maxCopilotRounds: refinementConfig.maxCopilotRounds,
    copilotReviewRequestStatus: snapshot.copilotReviewRequestStatus,
    postConvergenceSignificantChange: true,
    draftGate: gate({ visible: true, headSha: "cafef00", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "cafef00", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  // Both gate pre-approval: detect waits for the outstanding review instead of
  // entering pre_approval_gate; handoff waits for the same pending review.
  assert.equal(gateResult.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW);
  assert(gateResult.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("missing ciStatus fails closed to wait_for_ci instead of reopening gate progression", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.lifecycleState, STATE.WAITING_FOR_CI);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
});

test("issue 4090: the draft and ready wait_for_ci results carry the wait remedy that names the mismatch recovery, the mergeability hold none", () => {
  const draft = { pr: 266, repo: "o/r", currentHeadSha: "fedcba987654", prDraft: true, lifecycleState: STATE.PR_DRAFT, ciStatus: "pending", draftGate: gate({ visible: false }), draftGateMarker: gate({ visible: false }) };
  const ready = {
    pr: 266, repo: "o/r", currentHeadSha: "fedcba987654", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, loopDisposition: DISPOSITION.CLEAN_CONVERGED, sameHeadCleanConverged: true, ciStatus: "pending",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }), draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }), preApprovalGateMarker: gate({ visible: false }),
  };
  const roundCap = { ...ready, lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK };
  for (const input of [draft, ready, roundCap]) {
    const result = evaluatePrGateCoordination(input);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
    assert.match(result.agentRemedy.command, /wait-pr-checks\.mjs --repo o\/r --pr 266 --timeout 600$/);
    assert.match(result.agentRemedy.summary, /`checkStateMismatches`.*`recovery`.*rerun-failed-ci\.mjs --check-state-mismatch/);
    assert.equal(result.blockedOn, undefined);
    // Without a repo slug the result keeps no remedy rather than the operator-decision fallback.
    const bare = evaluatePrGateCoordination({ ...input, repo: undefined });
    assert.equal(bare.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
    assert.equal(bare.agentRemedy, undefined);
    assert.equal(bare.blockedOn, undefined);
  }
  const unknown = evaluatePrGateCoordination({ ...ready, mergeable: "UNKNOWN" });
  assert.equal(unknown.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert.match(unknown.reason, /mergeable=UNKNOWN/i);
  assert.equal(unknown.agentRemedy, undefined);
});

test("current-head clean pre-approval evidence advances to final approval boundary", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: "CLEAN",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert.equal(result.preApprovalGate.currentHead, true);
  assert.equal(result.preApprovalGate.currentHeadClean, true);
  assert.equal(result.mergeStateStatus, "CLEAN");
  assert.deepEqual(result.conflictFiles, []);
});

test("non-draft PR with clean draft_gate on a different head still allows post-draft flow (one-time boundary)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "newhead999999",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "oldhead111", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "oldhead111", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert.equal(result.draftGate.currentHead, false);
  assert.equal(result.draftGate.cleanEvidenceExists, true);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.equal(
    result.reason,
    "The PR is ready for review but the post-draft external review cycle has not started yet; request Copilot review before any `pre_approval_gate` entry.",
  );
});

test("non-draft PR without any clean draft_gate evidence reconciles the draft gate instead of entering post-draft external review", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.equal(
    result.reason,
    "Clean draft_gate evidence is required before merge (no gate exemptions, #579). No visible clean draft_gate comment exists for this PR; run reconcile_draft_gate before proceeding.",
  );
});

test("non-draft PR with visible non-clean draft_gate evidence reconciles the draft gate instead of following post-draft flow", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "findings_present" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "findings_present", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGate.anyVisible, true);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.match(result.reason, /not clean/i);
});


test("conflicted PR returns the conflict-resolution boundary and reports conflicted files", () => {
  const result = evaluatePrGateCoordination({
    pr: 370,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    mergeStateStatus: "DIRTY",
    conflictFiles: ["config.test.mjs", "extension/README.md"],
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.equal(result.mergeStateStatus, "DIRTY");
  assert.deepEqual(result.conflictFiles, ["config.test.mjs", "extension/README.md"]);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert.match(result.reason, /resolve the conflict locally on the PR branch/i);
  assert.match(result.reason, /config\.test\.mjs/i);
});

test("conflict state takes precedence over otherwise merge-ready current-head evidence", () => {
  const result = evaluatePrGateCoordination({
    pr: 370,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    mergeStateStatus: "CONFLICTING",
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
});

test("CONFLICTING mergeable blocks the gate even with clean evidence and no mergeStateStatus/conflictFiles (#980)", () => {
  const result = evaluatePrGateCoordination({
    pr: 980,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    mergeable: "CONFLICTING",
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.match(result.reason, /mergeable: CONFLICTING/i);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
});

test("UNKNOWN mergeable holds the gate for a recheck and never passes (#980)", () => {
  const result = evaluatePrGateCoordination({
    pr: 980,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    mergeable: "UNKNOWN",
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert.equal(result.loopDisposition, DISPOSITION.PENDING);
  assert.match(result.reason, /mergeable=UNKNOWN/i);
  // never a pass to final approval
  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
});

test("MERGEABLE does not block the normal post-draft flow (#980)", () => {
  const result = evaluatePrGateCoordination({
    pr: 980,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
  });

  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
});

test("local git conflict files trigger the conflict-resolution boundary even without DIRTY mergeStateStatus", () => {
  const result = evaluatePrGateCoordination({
    pr: 370,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    mergeStateStatus: "CLEAN",
    conflictFiles: [".pi/dev-loop/defaults.yaml"],
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.deepEqual(result.conflictFiles, [".pi/dev-loop/defaults.yaml"]);
});

test("normalizeConflictFiles preserves opaque path strings while still rejecting blank entries", () => {
  const result = evaluatePrGateCoordination({
    pr: 370,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    mergeStateStatus: "CLEAN",
    conflictFiles: ["  spaced-path.txt  ", "   ", "  spaced-path.txt  "],
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.deepEqual(result.conflictFiles, ["  spaced-path.txt  "]);
});

test("internal-only PR with explicit reviewMode skips to pre-approval gate after draft→ready", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  // Internal-only PRs skip Copilot review and go straight to pre-approval gate
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert.match(result.reason, /internal-only/i);
});

test("internal-only PR with both gates clean goes straight to final approval", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert.match(result.reason, /internal-only/i);
});

test("PR without explicit reviewMode uses standard Copilot review path (default)", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  // Without reviewMode, default to standard external Copilot review
  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// #832: maxCopilotRounds: 0 disables the external Copilot review gate entirely
// (reusing the internal_only routing — skip Copilot, go to pre-approval).

test("maxCopilotRounds: 0 disables Copilot — ready PR skips to pre-approval gate", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    maxCopilotRounds: 0,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert.match(result.reason, /disabled.*maxCopilotRounds: 0/i);
});

test("maxCopilotRounds: 0 with both gates clean goes straight to final approval (no Copilot)", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    maxCopilotRounds: 0,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert.match(result.reason, /disabled.*maxCopilotRounds: 0/i);
});

test("shouldGuardCopilotReviewRequest: never forces a request when maxCopilotRounds is 0", () => {
  // At a pre-approval boundary, status none, never requested, not converged —
  // normally this would force a request; with the gate disabled it must not.
  const guarded = shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 0,
    copilotReviewEverFormallyRequested: false,
    maxCopilotRounds: 0,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_NEEDED,
  });
  assert.equal(guarded, false);

  // Sanity: with the default cap it WOULD guard in the same situation.
  const guardedDefault = shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 0,
    copilotReviewEverFormallyRequested: false,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_NEEDED,
  });
  assert.equal(guardedDefault, true);
});

test("internal-only PR without clean draft gate reconciles the draft gate instead of entering pre-approval gate window", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
});


test("PR_READY_NO_FEEDBACK internal_only blocks on CI failure", () => {
  const result = evaluatePrGateCoordination({
    pr: 553,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    reviewMode: "internal_only",
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "failure",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /failing CI/i);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
});

test("PR_READY_NO_FEEDBACK internal_only blocks on crediblyGreen CI", () => {
  const result = evaluatePrGateCoordination({
    pr: 553,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    reviewMode: "internal_only",
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "crediblyGreen",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /unconfirmed/i);
});

test("internal-only PR with clean current-head draft and pre-approval gates reaches final approval", () => {
  const result = evaluatePrGateCoordination({
    pr: 298,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert.match(result.reason, /internal-only/i);
});

test("draft PR with clean current-head draft_gate sets cleanEvidenceExists", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.draftGate.cleanEvidenceExists, true);
  assert.equal(result.draftGate.currentHeadClean, true);
});

test("converged non-draft PR without clean draft_gate evidence reconciles the draft gate instead of entering pre-approval gate window", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.anyVisible, false);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("converged non-draft PR without clean draft_gate evidence is blocked from final approval (#579 enforcement)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  // #579: FINAL_APPROVAL_READY requires clean draft_gate evidence — no exemptions
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.preApprovalGate.currentHeadClean, true);
  assert.match(result.reason, /no gate exemptions, #579/i);
});

// #2354: the round cap never substitutes for draft_gate evidence. A PR at the
// round cap with no clean draft_gate evidence must reconcile the draft gate,
// exactly like a below-cap PR (no gate exemptions, #579) — never a forced
// draftGateAlreadySatisfied: true that hides the missing evidence.
test("round-cap clean fallback without draft_gate evidence still reconciles the draft gate (#2354)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  // The round cap does not exempt the draft gate — reconcile it like any other state.
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
  assert.match(result.reason, /no gate exemptions, #579/i);
  assert.ok(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
  assert.ok(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
});

// Backward compat: non-round-cap path still requires draft_gate evidence
test("non-round-cap PR without draft_gate evidence is still blocked from final approval (#587 backward compat)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  // Not at round cap → still blocked on draft_gate
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.match(result.reason, /no gate exemptions, #579/i);
});

test("#836: a PR un-drafted externally before draft_gate ran is caught at the merge boundary (reconcile_draft_gate, #579) — the out-of-order transition is no longer silent", () => {
  // #836 defect 2: a PR was marked ready-for-review outside the loop, so draft_gate never ran
  // and no draft_gate comment exists. The original report was that "no detector caught the
  // out-of-order transition." It is caught now: a non-draft PR with no clean draft_gate evidence
  // (and not in the round-cap clean-fallback equivalence of #587) cannot reach final approval —
  // it routes to reconcile_draft_gate and merge is forbidden.
  const result = evaluatePrGateCoordination({
    pr: 20326,
    currentHeadSha: "abc123456789",
    prDraft: false, // un-drafted externally
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 5, // NOT at the cap → the #587 round-cap draft-gate equivalence does not apply
    draftGate: gate({ visible: false }), // draft_gate never ran
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGateAlreadySatisfied, false);
  // Lock the "draft_gate never ran" precondition: no clean evidence, and no visible
  // draft_gate comment at all (matches the surrounding #579/#587 tests).
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGate.anyVisible, false);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert.match(result.reason, /no gate exemptions, #579/i);
});

// #2354 AC1: the round cap must never substitute for draft_gate evidence, in
// the pre-approval/CI-wait/blocked sub-branches below of every round-cap
// state that this shared table can drive with preApprovalGate fixed
// invisible. Each scenario has no clean draft_gate evidence, so
// draftGateAlreadySatisfied must read false regardless of roundCapReached.
// The round-cap TITLE-MARKER-blocked sites are NOT reachable through this
// table (they require a clean/visible preApprovalGate, which this table
// never sets); they are covered by the standalone test immediately below.
for (const scenario of [
  {
    name: "ROUND_CAP_CLEAN_FALLBACK blocked on failing CI",
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    ciStatus: "failure",
    expectedGateBoundary: PR_CHECKPOINT.BLOCKED,
  },
  {
    name: "ROUND_CAP_CLEAN_FALLBACK blocked on credibly-green CI",
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    ciStatus: "crediblyGreen",
    expectedGateBoundary: PR_CHECKPOINT.BLOCKED,
  },
  {
    name: "ROUND_CAP_CLEAN_FALLBACK with pending CI reconciles the draft gate",
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    ciStatus: "pending",
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
  {
    name: "ROUND_CAP_CLEAN_FALLBACK with green CI reconciles the draft gate",
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    ciStatus: "success",
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
  {
    name: "ROUND_CAP_REACHED grant with green CI reconciles the draft gate",
    lifecycleState: STATE.ROUND_CAP_REACHED,
    ciStatus: "success",
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
  {
    name: "READY_TO_REREQUEST_REVIEW blocked on failing CI at the round cap",
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    ciStatus: "failure",
    expectedGateBoundary: PR_CHECKPOINT.BLOCKED,
  },
  {
    name: "READY_TO_REREQUEST_REVIEW with pending CI at the round cap reconciles the draft gate",
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    ciStatus: "pending",
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
  {
    name: "READY_TO_REREQUEST_REVIEW with green CI at the round cap reconciles the draft gate",
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
  {
    name: "LOW_SIGNAL_CONVERGED blocked on failing CI",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    ciStatus: "failure",
    expectedGateBoundary: PR_CHECKPOINT.BLOCKED,
  },
  {
    name: "LOW_SIGNAL_CONVERGED with pending CI reconciles the draft gate",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    ciStatus: "pending",
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
  {
    name: "LOW_SIGNAL_CONVERGED with green CI reconciles the draft gate",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    ciStatus: "success",
    expectedGateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
  },
]) {
  test(`round cap never substitutes for draft_gate evidence: ${scenario.name} (#2354)`, () => {
    const result = evaluatePrGateCoordination({
      pr: 2354,
      currentHeadSha: "29aa40b7deadbeef",
      prDraft: false,
      lifecycleState: scenario.lifecycleState,
      loopDisposition: DISPOSITION.CLEAN_CONVERGED,
      sameHeadCleanConverged: scenario.sameHeadCleanConverged ?? false,
      ciStatus: scenario.ciStatus,
      unresolvedThreadCount: scenario.unresolvedThreadCount,
      copilotConvergenceOk: scenario.copilotConvergenceOk,
      copilotReviewRoundCount: 5,
      maxCopilotRounds: 5,
      draftGate: gate({ visible: false }),
      draftGateMarker: gate({ visible: false }),
      preApprovalGate: gate({ visible: false }),
      preApprovalGateMarker: gate({ visible: false }),
    });

    assert.equal(result.gateBoundary, scenario.expectedGateBoundary);
    assert.equal(result.draftGate.cleanEvidenceExists, false);
    assert.equal(result.draftGateAlreadySatisfied, false);
    if (scenario.expectedGateBoundary === PR_CHECKPOINT.DRAFT_GATE_NEEDED) {
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
      assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE]);
      assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    }
  });
}

// The core evaluator's own draft-evidence guard fires at every one of the
// five gate boundaries requiring clean draft_gate evidence — including
// feedback_resolution, which has no inline draft_gate check of its own.
test("non-draft PR with unresolved feedback and no draft_gate evidence reconciles the draft gate instead of following the feedback-resolution path", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.UNRESOLVED_FEEDBACK_PRESENT,
    loopDisposition: DISPOSITION.UNRESOLVED_FEEDBACK,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// Control: the same unresolved-feedback state with clean draft_gate evidence
// is unguarded and follows the ordinary feedback-resolution boundary.
test("non-draft PR with unresolved feedback and clean draft_gate evidence follows the feedback-resolution path", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.UNRESOLVED_FEEDBACK_PRESENT,
    loopDisposition: DISPOSITION.UNRESOLVED_FEEDBACK,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FEEDBACK_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK));
});

// The guard also covers results the unsettled-Copilot entry guard itself
// produces (POST_DRAFT_EXTERNAL_REVIEW / wait_for_copilot_review): without
// clean draft_gate evidence, reconcile_draft_gate wins over the wait.
test("outstanding Copilot review request with no draft_gate evidence reconciles the draft gate instead of waiting on Copilot", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "requested",
    ciStatus: "success",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW));
});

// Control: the same outstanding-Copilot-request state with clean draft_gate
// evidence is unguarded and waits on the outstanding Copilot review.
test("outstanding Copilot review request with clean draft_gate evidence waits on Copilot", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "requested",
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW);
});

// AC: the guarded result has the EXACT post-pass shape — deep-equal locks
// every field, not just the ones a targeted assert would sample. Two cases:
// no visible draft_gate comment at all (anyVisible: false), and a visible but
// non-clean draft_gate comment (anyVisible: true).
test("guard rewrite deep-equals the exact expected shape when no draft_gate comment is visible (anyVisible: false)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  const invisibleGateStatus = {
    visible: false,
    markerVisible: false,
    anyVisible: false,
    currentHead: false,
    headSha: null,
    verdict: null,
    findingsSummary: null,
    nextAction: null,
    contractComplete: false,
    currentHeadClean: false,
    markerCleanThreadsUnresolved: false,
    markerCleanThreadStateUnreadable: false,
    cleanEvidenceExists: false,
  };

  assert.deepEqual(result, {
    ok: true,
    pr: 266,
    currentHeadSha: "abc123456789",
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    gateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
    draftGate: invisibleGateStatus,
    preApprovalGate: invisibleGateStatus,
    allowedNextActions: [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE],
    forbiddenActions: [
      PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE,
      PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW,
      PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW,
      PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW,
      PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE,
      PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL,
      PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY,
    ],
    nextAction: PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE,
    reason: "Clean draft_gate evidence is required before merge (no gate exemptions, #579). No visible clean draft_gate comment exists for this PR; run reconcile_draft_gate before proceeding.",
    mergeStateStatus: null,
    conflictFiles: [],
    draftGateAlreadySatisfied: false,
    copilotReviewRoundCount: 0,
    gateEvidenceRequiredForMerge: true,
    gateEvidenceNote: null,
  });
  assert.equal(result.lifecycleState, STATE.PR_READY_NO_FEEDBACK);
  assert.equal(result.loopDisposition, DISPOSITION.ACTION_REQUIRED);
});

test("guard rewrite deep-equals the exact expected shape when a non-clean draft_gate comment is visible (anyVisible: true)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "findings_present" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "findings_present", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.deepEqual(result, {
    ok: true,
    pr: 266,
    currentHeadSha: "abc123456789",
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    gateBoundary: PR_CHECKPOINT.DRAFT_GATE_NEEDED,
    draftGate: {
      visible: true,
      markerVisible: true,
      anyVisible: true,
      currentHead: true,
      headSha: "abc1234",
      verdict: "findings_present",
      findingsSummary: null,
      nextAction: null,
      contractComplete: true,
      currentHeadClean: false,
      markerCleanThreadsUnresolved: false,
      markerCleanThreadStateUnreadable: false,
      cleanEvidenceExists: false,
    },
    preApprovalGate: {
      visible: false,
      markerVisible: false,
      anyVisible: false,
      currentHead: false,
      headSha: null,
      verdict: null,
      findingsSummary: null,
      nextAction: null,
      contractComplete: false,
      currentHeadClean: false,
      markerCleanThreadsUnresolved: false,
      markerCleanThreadStateUnreadable: false,
      cleanEvidenceExists: false,
    },
    allowedNextActions: [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE],
    forbiddenActions: [
      PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE,
      PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW,
      PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW,
      PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW,
      PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE,
      PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL,
      PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY,
    ],
    nextAction: PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE,
    reason: "Clean draft_gate evidence is required before merge (no gate exemptions, #579). A draft_gate comment exists but is not clean; convert the PR back to draft before re-running draft_gate, or clear the existing evidence before running reconcile_draft_gate.",
    mergeStateStatus: null,
    conflictFiles: [],
    draftGateAlreadySatisfied: false,
    copilotReviewRoundCount: 0,
    gateEvidenceRequiredForMerge: true,
    gateEvidenceNote: null,
  });
  assert.equal(result.lifecycleState, STATE.PR_READY_NO_FEEDBACK);
  assert.equal(result.loopDisposition, DISPOSITION.ACTION_REQUIRED);
});

// #2354 AC1 (continued): the round-cap title-marker-blocked return site
// (ROUND_CAP_CLEAN_FALLBACK reaching buildTitleMarkerBlockedResult) used to
// force `draftGateAlreadySatisfied: true` unconditionally in that branch
// (roundCapReached is always true there), even with a blocking WIP title and
// no clean draft_gate evidence at all.
test("round cap title-marker block at ROUND_CAP_CLEAN_FALLBACK never reports a false-satisfied draft gate (#2354)", () => {
  const result = evaluatePrGateCoordination({
    pr: 2354,
    currentHeadSha: "abc123456789",
    prDraft: false,
    prTitle: "WIP: still working",
    lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    ciStatus: "success",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /merge-blocking marker/i);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
});

// #2354 AC3: draftGateAlreadySatisfied is always the pure function of
// (prDraft, draftGate.cleanEvidenceExists) — never the round cap — for both
// draft and ready PRs, with and without clean draft evidence, below and at
// the round cap.
for (const scenario of [
  { name: "draft PR, no draft_gate evidence", prDraft: true, lifecycleState: STATE.PR_DRAFT, cleanDraftEvidence: false },
  { name: "draft PR, clean draft_gate evidence", prDraft: true, lifecycleState: STATE.PR_DRAFT, cleanDraftEvidence: true },
  // Draft-PR rows AT the round cap (copilotReviewRoundCount === maxCopilotRounds):
  // the PR_DRAFT branch's blocked/waiting-for-CI return sites used to force
  // `draftGateAlreadySatisfied: true` once the cap was reached, regardless of
  // (prDraft, cleanEvidenceExists) — a draft PR can never have already
  // satisfied a gate it structurally has not yet run. The CI-failure/pending
  // sub-branches of this exact deadlock are covered separately below (ciStatus
  // is fixed to "success" in this shared loop).
  { name: "draft PR, no draft_gate evidence, at the round cap", prDraft: true, lifecycleState: STATE.PR_DRAFT, copilotReviewRoundCount: 5, maxCopilotRounds: 5, cleanDraftEvidence: false },
  { name: "draft PR, clean draft_gate evidence, at the round cap", prDraft: true, lifecycleState: STATE.PR_DRAFT, copilotReviewRoundCount: 5, maxCopilotRounds: 5, cleanDraftEvidence: true },
  { name: "ready PR, no draft_gate evidence, below the round cap", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, sameHeadCleanConverged: true, copilotReviewRoundCount: 2, maxCopilotRounds: 5, cleanDraftEvidence: false },
  { name: "ready PR, no draft_gate evidence, at the round cap", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, sameHeadCleanConverged: true, copilotReviewRoundCount: 5, maxCopilotRounds: 5, cleanDraftEvidence: false },
  { name: "ready PR, clean draft_gate evidence, below the round cap", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, sameHeadCleanConverged: true, copilotReviewRoundCount: 2, maxCopilotRounds: 5, cleanDraftEvidence: true },
  { name: "ready PR, clean draft_gate evidence, at the round cap", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, sameHeadCleanConverged: true, copilotReviewRoundCount: 5, maxCopilotRounds: 5, cleanDraftEvidence: true },
]) {
  test(`draftGateAlreadySatisfied === (!prDraft && cleanEvidenceExists): ${scenario.name} (#2354)`, () => {
    const draftGate = scenario.cleanDraftEvidence
      ? gate({ visible: true, headSha: "7e0e303b", verdict: "clean" })
      : gate({ visible: false });
    const draftGateMarker = scenario.cleanDraftEvidence
      ? gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true })
      : gate({ visible: false });

    const result = evaluatePrGateCoordination({
      pr: 2354,
      currentHeadSha: "abc123456789",
      prDraft: scenario.prDraft,
      lifecycleState: scenario.lifecycleState,
      loopDisposition: DISPOSITION.CLEAN_CONVERGED,
      sameHeadCleanConverged: scenario.sameHeadCleanConverged ?? false,
      ciStatus: "success",
      copilotReviewRoundCount: scenario.copilotReviewRoundCount ?? 0,
      maxCopilotRounds: scenario.maxCopilotRounds ?? 5,
      draftGate,
      draftGateMarker,
      preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
      preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    });

    assert.equal(
      result.draftGateAlreadySatisfied,
      !scenario.prDraft && result.draftGate.cleanEvidenceExists,
    );
  });
}

// #2354 AC3 (continued): the PR_DRAFT branch's CI-failure/pending return
// sites, at the round cap, without clean current-head draft_gate evidence.
// These used to force `draftGateAlreadySatisfied: true` once the cap was
// reached even though the PR is still draft and has never run draft_gate.
test("draft PR at the round cap with failing CI is blocked without a false-satisfied draft gate (#2354)", () => {
  const result = evaluatePrGateCoordination({
    pr: 2354,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    ciStatus: "failure",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
});

test("draft PR at the round cap waits for CI without a false-satisfied draft gate (#2354)", () => {
  const result = evaluatePrGateCoordination({
    pr: 2354,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    ciStatus: "pending",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
});

// ── LOW_SIGNAL_CONVERGED gate routing tests ─────────────────────────────

import { normalizeSnapshot } from "../src/loop/copilot-loop-state.mjs";

test("LOW_SIGNAL_CONVERGED routes to pre-approval gate when CI is green", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED,
    loopDisposition: DISPOSITION.DONE,
    // low-signal convergence is only reachable after real Copilot rounds
    // (interpreter requires copilotReviewRoundCount > lowSignalRoundThreshold,
    // default 3). The #2146 never-driven entry guard is keyed on a CURRENT-HEAD
    // review, so this legit convergence carries copilotReviewOnCurrentHead: true.
    copilotReviewRoundCount: 5,
    copilotReviewOnCurrentHead: true,
    prDraft: false, ciStatus: "success",
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGate: {},
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.ok(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert.match(result.reason, /low-signal/i);
});

test("LOW_SIGNAL_CONVERGED with clean pre-approval gate advances to final approval", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17, currentHeadSha: "abc1234",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    copilotReviewRoundCount: 5,
    copilotReviewOnCurrentHead: true,
    prDraft: false, ciStatus: "success",
    preApprovalGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGateMarker: { visible: true, verdict: "clean", headSha: "abc1234", contractComplete: true },
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert.match(result.reason, /low-signal/i);
});

test("LOW_SIGNAL_CONVERGED waits for CI when pending", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    prDraft: false, ciStatus: "pending",
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGate: {},
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
});

test("LOW_SIGNAL_CONVERGED blocks on CI failure", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    prDraft: false, ciStatus: "failure",
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGate: {},
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
});
test("LOW_SIGNAL_CONVERGED blocks on crediblyGreen CI", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    prDraft: false, ciStatus: "crediblyGreen",
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGate: {},
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.match(result.reason, /unconfirmed/i);
});

test("LOW_SIGNAL_CONVERGED without clean draft_gate evidence is blocked from final approval (#579)", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17, currentHeadSha: "abc1234",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    prDraft: false, ciStatus: "success",
    preApprovalGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGateMarker: { visible: true, verdict: "clean", headSha: "abc1234", contractComplete: true },
    draftGate: { visible: false },
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.match(result.reason, /no gate exemptions, #579/i);
});

// The draft_gate evidence guard applies before pre-approval evidence is ever
// consulted: a below-cap LOW_SIGNAL_CONVERGED PR with neither draft_gate nor
// pre_approval_gate evidence must still reconcile the draft gate, not fall
// through to PRE_APPROVAL_GATE_WINDOW on the missing pre-approval evidence.
test("LOW_SIGNAL_CONVERGED below the round cap with no draft_gate evidence reconciles the draft gate instead of entering pre-approval gate window", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 5,
    copilotReviewOnCurrentHead: true,
    prDraft: false, ciStatus: "success",
    draftGate: { visible: false },
    preApprovalGate: {},
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// Control for the test above: the same below-cap LOW_SIGNAL_CONVERGED PR with
// clean draft_gate evidence (still no pre-approval evidence) reaches
// PRE_APPROVAL_GATE_WINDOW, proving the prior test's DRAFT_GATE_NEEDED result
// comes from the missing draft_gate evidence, not from being below the cap.
test("LOW_SIGNAL_CONVERGED below the round cap with clean draft_gate evidence enters the pre-approval gate window", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17,
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    copilotReviewRoundCount: 3,
    maxCopilotRounds: 5,
    copilotReviewOnCurrentHead: true,
    prDraft: false, ciStatus: "success",
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGate: {},
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
});

test("internal-only PR without clean draft_gate evidence is blocked from final approval (#579)", () => {
  const result = evaluatePrGateCoordination({
    pr: 298, currentHeadSha: "abc123456789",
    prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED, reviewMode: "internal_only",
    draftGate: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.match(result.reason, /no gate exemptions, #579/i);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
});

test("converged PR with findings_present draft_gate is blocked from final approval (#579 cleanEvidenceExists)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266, currentHeadSha: "abc123456789",
    prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED, sameHeadCleanConverged: true,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "old1111", verdict: "findings_present" }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGate.anyVisible, true);
  assert.match(result.reason, /no gate exemptions, #579/i);
});



test("normalizeSnapshot preserves valid lastCopilotRoundMaxSignal", () => {
  assert.equal(normalizeSnapshot({ prExists: true, prNumber: 17, lastCopilotRoundMaxSignal: "high" }).lastCopilotRoundMaxSignal, "high");
  assert.equal(normalizeSnapshot({ prExists: true, prNumber: 17, lastCopilotRoundMaxSignal: "mid" }).lastCopilotRoundMaxSignal, "mid");
  assert.equal(normalizeSnapshot({ prExists: true, prNumber: 17, lastCopilotRoundMaxSignal: "low" }).lastCopilotRoundMaxSignal, "low");
});

test("normalizeSnapshot rejects invalid lastCopilotRoundMaxSignal values", () => {
  assert.equal(normalizeSnapshot({ prExists: true, prNumber: 17, lastCopilotRoundMaxSignal: "critical" }).lastCopilotRoundMaxSignal, null);
  assert.equal(normalizeSnapshot({ prExists: true, prNumber: 17, lastCopilotRoundMaxSignal: "" }).lastCopilotRoundMaxSignal, null);
  assert.equal(normalizeSnapshot({ prExists: true, prNumber: 17 }).lastCopilotRoundMaxSignal, null);
});

test("gateEvidenceRequiredForMerge is always true in coordination output", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc1234",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateEvidenceRequiredForMerge, true);
});

test("draft PR is blocked when refinement artifact is missing on linked issue (#532)", () => {
  const result = evaluatePrGateCoordination({
    pr: 532,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: 532,
      source: "missing",
      reason: "Issue body has no Acceptance criteria section, no DoD section, and no linked refinement doc.",
      finding: "missing_refinement_artifact",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert.match(result.reason, /no refinement artifact/i);
  assert.match(result.reason, /#532/);
  assert.match(result.reason, /missing_refinement_artifact/);
  assert.equal(result.refinementArtifact?.status, "missing");
  assert.equal(result.refinementArtifact?.linkedIssue, 532);
});

// #1877: the draft gate is the unconditional backstop for the enqueue gate's
// matrix floor, so its blocked reason must use the SAME finding taxonomy
// and name the actually-missing/invalid artifact — a checklist-only linked
// issue is a missing_ac_dod_matrix miss, not "no artifact" (#1951; the stale
// generic wording would misdirect the fix and drift from QUEUE-ENQUEUE-
// REFINEMENT-GATE / ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR guidance).
test("draft PR blocked reason names the missing matrix for a #1951 checklist-only linked issue (missing_ac_dod_matrix)", () => {
  const result = evaluatePrGateCoordination({
    pr: 900,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: 900,
      specSource: "linked_issue",
      source: "missing",
      reason: "Issue body carries AC/DoD/Non-goals content but no authoritative AC→DoD mapping matrix table (#1951, rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR).",
      finding: "missing_ac_dod_matrix",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.equal(result.refinementArtifact?.status, "missing");
  assert.match(result.reason, /#900/);
  assert.match(result.reason, /incomplete refinement matrix/);
  assert.match(result.reason, /AC→DoD mapping matrix/);
  assert.match(result.reason, /finding=missing_ac_dod_matrix/);
  assert.doesNotMatch(result.reason, /no refinement artifact/);
});

test("draft PR blocked reason names the invalid matrix for a #1951 malformed-matrix linked issue (malformed_ac_dod_matrix)", () => {
  const result = evaluatePrGateCoordination({
    pr: 901,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: 901,
      specSource: "linked_issue",
      source: "issue-body-matrix",
      reason: "Issue body carries an AC→DoD mapping matrix but it is not a valid semantic mapping (#1951, rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR).",
      finding: "malformed_ac_dod_matrix",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.match(result.reason, /valid AC→DoD mapping matrix/);
  assert.match(result.reason, /finding=malformed_ac_dod_matrix/);
  assert.doesNotMatch(result.reason, /no refinement artifact/);
});

test("draft PR blocked reason names the missing matrix arm for a #1877 AC+DoD linked issue with no Non-goals (missing_explicit_non_goals)", () => {
  const result = evaluatePrGateCoordination({
    pr: 902,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: 902,
      specSource: "linked_issue",
      source: "issue-body-matrix",
      reason: "Issue body carries the Acceptance criteria and Definition of done checklists but no explicit Non-goals section; the tracker-backed refinement contract requires the full AC/DoD/Non-goals matrix (#1877, rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR).",
      finding: "missing_explicit_non_goals",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.equal(result.refinementArtifact?.status, "missing");
  assert.match(result.reason, /#902/);
  assert.match(result.reason, /incomplete refinement matrix/);
  assert.match(result.reason, /explicit Non-goals section/);
  assert.match(result.reason, /finding=missing_explicit_non_goals/);
  assert.doesNotMatch(result.reason, /no refinement artifact/);
});

test("draft PR is not blocked when refinement artifact is present (#532)", () => {
  const result = evaluatePrGateCoordination({
    pr: 532,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "present",
      linkedIssue: 532,
      source: "issue-body-matrix",
      acItems: ["First AC", "Second AC"],
      reason: "Found 2 Acceptance criteria checklist item(s) in the issue body.",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.equal(result.refinementArtifact?.status, "present");
});

test("draft PR is not blocked when refinement artifact is present via issue-less PR-body-as-spec", () => {
  const result = evaluatePrGateCoordination({
    pr: 1231,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "present",
      linkedIssue: null,
      specSource: "pr_body",
      reason: "Refinement artifact present via the PR body itself (issue-less lightweight PR-body-as-spec; validate-pr-body-spec --no-issue clean).",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
});

test("draft PR blocked reason names the PR-body validation failure, not a linked issue, when refinement artifact is issue-less", () => {
  const result = evaluatePrGateCoordination({
    pr: 1231,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: null,
      specSource: "pr_body",
      reason: "PR body fails the issue-less lightweight spec-of-record validation (validate-pr-body-spec --no-issue: missing_acceptance_criteria).",
      finding: "missing_refinement_artifact",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.match(result.reason, /missing_acceptance_criteria/);
  assert.match(result.reason, /missing_refinement_artifact/);
  assert.doesNotMatch(result.reason, /linked issue/i);
});

test("draft PR blocked reason names the plan-file validation failure, not a linked issue, when refinement artifact is plan-file-backed", () => {
  const result = evaluatePrGateCoordination({
    pr: 1231,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: null,
      specSource: "plan_file",
      reason: "PR body names the promoted plan doc `docs/phases/phase-9.md` as the spec-of-record but carries no Acceptance criteria / DoD checklist content; a bare marker sentence cannot satisfy the refinement check.",
      finding: "missing_refinement_artifact",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.match(result.reason, /docs\/phases\/phase-9\.md/);
  assert.match(result.reason, /missing_refinement_artifact/);
  assert.doesNotMatch(result.reason, /linked issue/i);
});

test("refinement block takes precedence over non-draft branches for draft PRs", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    mergeStateStatus: "CLEAN",
    conflictFiles: [],
    refinementArtifact: {
      status: "missing",
      linkedIssue: 10,
      source: "missing",
      reason: "no artifact",
      finding: "missing_refinement_artifact",
    },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
});

test("non-draft PRs do not block on missing refinement artifact (already left draft)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc1234567",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    refinementArtifact: {
      status: "missing",
      linkedIssue: 10,
      source: "missing",
      reason: "no artifact",
    },
  });

  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.refinementArtifact?.status, "missing");
});

// ── Branch freshness (BEHIND) gate tests (#566) ─────────────────────────

test("BEHIND mergeStateStatus blocks draft_gate entry (#566)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    mergeStateStatus: "BEHIND",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.equal(result.mergeStateStatus, "BEHIND");
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert.match(result.reason, /branch must be updated from base/i);
});

test("BEHIND mergeStateStatus blocks pre_approval_gate entry (#566)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: "BEHIND",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.equal(result.mergeStateStatus, "BEHIND");
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert.match(result.reason, /branch must be updated from base/i);
});

test("BEHIND takes precedence over clean settled review cycle (#566)", () => {
  const result = evaluatePrGateCoordination({
    pr: 370,
    currentHeadSha: "deadbeef1234",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    mergeStateStatus: "BEHIND",
    draftGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "deadbee", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "deadbee", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.equal(result.mergeStateStatus, "BEHIND");
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY));
  assert.match(result.reason, /branch must be updated from base/i);
});

test("BEHIND blocks even when both gates have clean current-head evidence (#566)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: "BEHIND",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
  assert.match(result.reason, /branch must be updated from base/i);
});

test("CLEAN mergeStateStatus still allows gate progression (#566 regression guard)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: "CLEAN",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
});

test("mergeStateStatus null still allows gate progression (#566 regression guard)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: null,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
});

// --- Copilot review request guard (#613) ---

test("shouldGuardCopilotReviewRequest returns true when copilot reviewed without formal request at pre_approval_gate", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), true);
});

test("guard returns false when the caller verified a carried convergence", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    postConvergenceReviewSuppressed: true,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), false);
});

test("guard returns false when formal request was made (requested)", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "requested",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: true,
    gateBoundary: PR_CHECKPOINT.FINAL_APPROVAL_READY,
  }), false);
});

test("guard returns false when already-requested", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "already-requested",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_NEEDED,
  }), false);
});

test("guard returns false for non-pre-approval gate boundaries", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW,
  }), false);
});

test("guard returns false for round-cap clean fallback (exhausted rounds + clean converged)", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: true,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), false);
});

test("guard returns true when maxCopilotRounds is null (no round cap configured)", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 100,
    maxCopilotRounds: null,
    sameHeadCleanConverged: true,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), true);
});


test("guard returns false when Copilot was ever formally requested (durable signal)", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 1,
    copilotReviewEverFormallyRequested: true,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), false);
});

test("guard returns false when review request status is unavailable", () => {
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "unavailable",
    copilotReviewRoundCount: 1,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW,
  }), false);
});

// #842: a merge-blocking marker in the PR title must re-block the
// final-approval boundary, mirroring the mark-ready transition guard.

test("WIP title blocks an otherwise final-approval-ready PR (title_marker_blocked)", () => {
  const result = evaluatePrGateCoordination({
    pr: 842,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    prTitle: "[WIP] add authentication flow",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.REPORT_BLOCKED]);
  assert.match(result.reason, /merge-blocking marker/i);
  assert.match(result.reason, /WIP/);
});

test("clean title still reaches final_approval_ready (title-marker control)", () => {
  const result = evaluatePrGateCoordination({
    pr: 842,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    ciStatus: "success",
    prTitle: "Add user authentication flow",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
});

test("title marker blocks final approval (independent of the removed retrospective gate)", () => {
  const result = evaluatePrGateCoordination({
    pr: 842,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    ciStatus: "success",
    prTitle: "DO NOT MERGE: pending infra",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.match(result.reason, /DO NOT MERGE/);
});

// #842 site 2: the converged settled-review branch
// (READY_TO_REREQUEST_REVIEW / CLEAN_CONVERGED with sameHeadCleanConverged).

test("WIP title blocks the converged settled-review final-approval site (site 2)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: "CLEAN",
    prTitle: "WIP: rework review loop",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /merge-blocking marker/i);
  assert.match(result.reason, /WIP/);
});

test("clean title still reaches final_approval_ready at the converged settled-review site (site 2)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    mergeStateStatus: "CLEAN",
    prTitle: "Rework review loop convergence",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
});

// #842 site 3: the low-signal / round-cap heuristic branch
// (LOW_SIGNAL_CONVERGED with clean pre-approval evidence).

test("WIP title blocks the low-signal heuristic final-approval site (site 3)", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17, currentHeadSha: "abc1234",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    prDraft: false, ciStatus: "success",
    prTitle: "🚧 still wiring up the heuristic",
    preApprovalGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGateMarker: { visible: true, verdict: "clean", headSha: "abc1234", contractComplete: true },
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
  });

  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /merge-blocking marker/i);
  assert.match(result.reason, /🚧/);
});

test("clean title still reaches final_approval_ready at the low-signal heuristic site (site 3)", () => {
  const result = evaluatePrGateCoordination({
    repo: "owner/repo", pr: 17, currentHeadSha: "abc1234",
    lifecycleState: STATE.LOW_SIGNAL_CONVERGED, loopDisposition: DISPOSITION.DONE,
    copilotReviewRoundCount: 5,
    copilotReviewOnCurrentHead: true,
    prDraft: false, ciStatus: "success",
    prTitle: "Wire up the convergence heuristic",
    preApprovalGate: { visible: true, verdict: "clean", headSha: "abc1234" },
    preApprovalGateMarker: { visible: true, verdict: "clean", headSha: "abc1234", contractComplete: true },
    draftGate: { visible: true, verdict: "clean", headSha: "abc1234" },
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
});

// #842 AC2: a WIP/DRAFT/DO NOT MERGE/🚧 title must also block the pre-approval
// gate ENTRY boundary for non-draft PRs (e.g. a PR un-drafted externally,
// bypassing ready-for-review). Draft PRs are NOT blocked — a WIP title is fine
// while the work is still in draft.

test("WIP title blocks a non-draft PR at the pre-approval gate boundary (#842 AC2)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    prTitle: "[WIP] converge the review loop",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /merge-blocking marker/i);
  assert.match(result.reason, /WIP/);
});

test("clean title still reaches the pre-approval gate boundary for a non-draft PR (#842 AC2 control)", () => {
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    prTitle: "Converge the review loop",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("draft PR with a WIP title is NOT blocked by the title guard (#842 AC2 — draft work continues)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    prTitle: "[WIP] still building this",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });

  assert.notEqual(result.lifecycleState, "title_marker_blocked");
  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.draftGate.cleanEvidenceExists, true);
});

// UI e2e auto-scoping precondition (#976) — path-triggered + fail-closed.
test("UI e2e: rendered-artifact change with passing coverage + designer evidence does not block", () => {
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: [REGISTERED_DECK],
    uiE2ePassed: true,
    designerReviewEvidence: [
      { artifact: REGISTERED_DECK, outcome: "ui_review_satisfied" },
    ],
    mergeable: "MERGEABLE",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("UI e2e: non-UI change is not subject to the precondition", () => {
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: ["packages/core/src/loop/x.mjs", "README.md"],
    mergeable: "MERGEABLE",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
});

test("UI e2e fail-closed: unregistered rendered artifact blocks the gate", () => {
  assert.ok(!REGISTERED_ARTIFACT_PATHS.includes("docs/articles/brand-new-page.html"), "fixture path must stay unregistered");
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: ["docs/articles/brand-new-page.html"],
    uiE2ePassed: true,
    mergeable: "MERGEABLE",
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_UI_E2E_SUITE);
  assert.equal(result.loopDisposition, DISPOSITION.ACTION_REQUIRED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /brand-new-page\.html/);
  assert.match(result.reason, /not registered/);
});

test("UI e2e fail-closed: registered artifact without passing coverage blocks", () => {
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: [VIEWER_SOURCE_PATHS[0]],
    uiE2ePassed: false,
    mergeable: "MERGEABLE",
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_UI_E2E_SUITE);
  assert.match(result.reason, /not passed for this head/);
});

// Designer/vision recorded-evidence precondition (#1443, ADR 0041 UI half) —
// path-triggered + fail-closed, an independent seam alongside UI e2e scoping.
test("designer review: rendered-artifact change w/ e2e passing but NO recorded evidence blocks", () => {
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: [REGISTERED_DECK],
    uiE2ePassed: true,
    mergeable: "MERGEABLE",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECORD_DESIGNER_REVIEW);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.DESIGNER_REVIEW_SCOPING);
  assert.match(result.reason, /Designer\/vision review evidence is required/);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("designer review: recorded evidence present but unsatisfied outcome blocks", () => {
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: [REGISTERED_DECK],
    uiE2ePassed: true,
    designerReviewEvidence: [
      { artifact: REGISTERED_DECK, outcome: "continue_ui_fix_loop" },
    ],
    mergeable: "MERGEABLE",
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECORD_DESIGNER_REVIEW);
  assert.match(result.reason, /not satisfied/);
});

test("designer review: light/spike relaxed-gate carve-out exempts the requirement", () => {
  const result = evaluatePrGateCoordination({
    pr: 11,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    changedFiles: [REGISTERED_DECK],
    uiE2ePassed: true,
    designerReviewExempt: true,
    ciStatus: "success",
    mergeable: "MERGEABLE",
  });
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.RECORD_DESIGNER_REVIEW);
  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.DESIGNER_REVIEW_SCOPING);
  // The designer carve-out lets the draft flow continue to its normal next action.
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
});

test("preApproval requireCi:false + zero-check CI (none) reaches the pre_approval boundary instead of waiting", () => {
  const result = evaluatePrGateCoordination({
    pr: 1337,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "none",
    preApprovalRequireCi: false,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.WAIT_FOR_CI));
});

test("preApproval requireCi default + zero-check CI (none) still waits on CI", () => {
  const result = evaluatePrGateCoordination({
    pr: 1337,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "none",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.lifecycleState, STATE.WAITING_FOR_CI);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.WAIT_FOR_CI));
});

test("preApproval requireCi:false ignores a real CI failure at the pre_approval boundary", () => {
  const result = evaluatePrGateCoordination({
    pr: 1337,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "failure",
    preApprovalRequireCi: false,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
});

// #1472: ROUND_CAP_REACHED is a compound "unresolved threads OR non-clean CI"
// hard stop with no dedicated boundary of its own. When a caller independently
// affirms zero unresolved threads and green CI on the current head — exactly
// the conditions buildRoundExhaustionGateEvidenceNote's own text promises — the
// evaluator must recommend run_pre_approval_gate AND grant it in
// allowedNextActions (never just forbiddenActions-silent), matching the
// nextAction/allowedNextActions/forbiddenActions agreement upsert-checkpoint-
// verdict.mjs (which validates against allowedNextActions/forbiddenActions,
// not nextAction) relies on.
test("round_cap_reached with zero unresolved threads and green CI allows run_pre_approval_gate (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  // Mirrors upsert-checkpoint-verdict.mjs's gate-entry validation exactly:
  // `gateActionForbidden = coordination.forbiddenActions.includes(requestedGateAction)`.
  assert.equal(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE), false);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert.equal(result.draftGateAlreadySatisfied, true);
  assert.match(result.reason, /round limit is exhausted/i);
  assert.ok(result.gateEvidenceNote);
  assert.match(result.gateEvidenceNote, /zero unresolved threads/i);
});

for (const [label, copilotConvergenceOk] of [["yellow", false], ["unknown", undefined]]) {
  test(`round_cap_reached fails closed on ${label} Copilot convergence (#2345)`, () => {
    const result = evaluatePrGateCoordination({
      pr: 2346,
      currentHeadSha: "29aa40b7deadbeef",
      prDraft: false,
      lifecycleState: STATE.ROUND_CAP_REACHED,
      loopDisposition: DISPOSITION.BLOCKED,
      ciStatus: "success",
      copilotReviewRoundCount: 2,
      maxCopilotRounds: 2,
      unresolvedThreadCount: 0,
      ...(copilotConvergenceOk === undefined ? {} : { copilotConvergenceOk }),
      draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
      draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
      preApprovalGate: gate({ visible: false }),
      preApprovalGateMarker: gate({ visible: false }),
    });

    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  });
}

for (const [label, copilotReviewOnCurrentHead, granted, currentHeadSha = "29aa40b7deadbeef", copilotPriorHeadBodyFeedbackUnresolved = false] of [
  ["absent", false, true],
  ["findings", true, false],
  ["absent (unknown head)", false, false, null],
  ["absent, earlier-head body finding without a record,", false, false, undefined, true],
  ["absent, earlier-head body fact missing,", false, false, undefined, null],
]) {
  test(`round_cap_reached with no-convergence and a ${label} current-head review ${granted ? "grants" : "blocks"} the round-cap fallback`, () => {
    // An absent current-head review at the cap IS the round-cap clean fallback;
    // the convergence evaluator's absent-review refusal must not block entry.
    // An unknown head never opens that fallback.
    const result = evaluatePrGateCoordination({
      pr: 2392,
      currentHeadSha,
      prDraft: false,
      lifecycleState: STATE.ROUND_CAP_REACHED,
      loopDisposition: DISPOSITION.BLOCKED,
      ciStatus: "success",
      copilotReviewRoundCount: 2,
      maxCopilotRounds: 2,
      unresolvedThreadCount: 0,
      copilotConvergenceOk: false,
      copilotReviewOnCurrentHead,
      copilotPriorHeadBodyFeedbackUnresolved,
      draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
      draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
      preApprovalGate: gate({ visible: false }),
      preApprovalGateMarker: gate({ visible: false }),
    });

    assert.equal(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE), !granted);
  });
}

// #1472 defer: when preApprovalRequireCi is false, ciConfirmedGreen is true
// regardless of the actual CI status, so a "failure" head can still reach this
// grant. The reason/gateEvidenceNote must not claim the CI is green in that
// case (a false claim in human-read gate evidence) — they must instead say CI
// was not required.
test("round_cap_reached with requireCi:false and failing CI grants run_pre_approval_gate without claiming green CI (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "failure",
    preApprovalRequireCi: false,
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.doesNotMatch(result.reason, /green CI/i);
  assert.match(result.reason, /CI not required by config/i);
  assert.ok(result.gateEvidenceNote);
  assert.doesNotMatch(result.gateEvidenceNote, /green.{0,20}CI/i);
  assert.match(result.gateEvidenceNote, /CI not required by config/i);
});

// crediblyGreen enters this branch only via requireCi:false (the strict-green
// grant rejects it as a basis, #1371) — so BOTH reason and note must name the
// actual basis, never "credibly green CI". Pins the ciDescriptor override:
// without it the note delegates to describeAcceptedCiState and disagrees.
test("round_cap_reached with requireCi:false and crediblyGreen CI names config-not-required as the basis in reason AND note (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "crediblyGreen",
    preApprovalRequireCi: false,
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.match(result.reason, /CI not required by config/i);
  assert.doesNotMatch(result.reason, /credibly green/i);
  assert.match(result.gateEvidenceNote, /CI not required by config/i);
  assert.doesNotMatch(result.gateEvidenceNote, /credibly green/i);
});

// #1371 re-verify: crediblyGreen is unconfirmed CI and stays blocked at the
// round-cap-reached fallback exactly as it does at every other pre-approval
// boundary in this file — this branch must not
// be the one place a crediblyGreen head is granted gate entry.
test("round_cap_reached with zero unresolved threads and credibly green CI stays blocked (#1371, #1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "crediblyGreen",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("round_cap_reached with clean current-head pre_approval AND clean draft_gate evidence reaches final approval (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "29aa40b7", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
});

// #579/#1472: mirrors "round_cap_clean_fallback with clean pre_approval but no
// draft_gate evidence reconciles the draft gate" for the ROUND_CAP_REACHED
// grant — a clean current head with no clean draft_gate evidence must
// reconcile the draft gate, NOT jump to final approval (#579 no gate
// exemptions). Pins the `!draftGate.cleanEvidenceExists` sub-branch: deleting
// it flips this exact shape from draft_gate_needed/reconcile_draft_gate to
// final_approval_ready/await_final_human_approval undetected.
test("round_cap_reached with clean current-head pre_approval but no draft_gate evidence reconciles the draft gate (#579, #1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "29aa40b7", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGate.cleanEvidenceExists, false);
  assert.equal(result.draftGateAlreadySatisfied, false);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
  assert.match(result.reason, /no gate exemptions, #579/i);
});

// Same shape with a blocking title marker: the grant returns final_approval_ready,
// and the title post-pass blocks that result before the draft-gate evidence guard
// runs. Fails without it: the WIP head routes to reconcile_draft_gate.
test("round_cap_reached grant shape with a WIP title blocks on the title marker, not reconcile_draft_gate (#842, #1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    prTitle: "WIP: do not merge yet",
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    preApprovalGate: gate({ visible: true, headSha: "29aa40b7", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.notEqual(result.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE));
});

// #1472: applyUnsettledCopilotReviewEntryGuard (the core-side #1190 mirror of
// the detector's formal-request guard) runs unconditionally after the
// evaluator's own ROUND_CAP_REACHED grant, on the SAME input this evaluator
// call receives. A lingering requested/already-requested Copilot review
// status on a post-cap head is for a review that can never come (no further
// round is permitted), so — same as ROUND_CAP_CLEAN_FALLBACK — it must not
// re-block this grant. Fails pre-fix: without widening this guard's exemption
// with isRoundCapReachedCleanGrant, both statuses get rewritten to
// waiting_for_copilot_review, dead-ending the loop.
for (const copilotReviewRequestStatus of ["requested", "already-requested"]) {
  test(`round_cap_reached + pre_approval_gate_window grant survives a lingering copilotReviewRequestStatus:${copilotReviewRequestStatus} (#1472)`, () => {
    const result = evaluatePrGateCoordination({
      pr: 1460,
      currentHeadSha: "29aa40b7deadbeef",
      prDraft: false,
      lifecycleState: STATE.ROUND_CAP_REACHED,
      loopDisposition: DISPOSITION.BLOCKED,
      ciStatus: "success",
      copilotReviewRoundCount: 2,
      maxCopilotRounds: 2,
      unresolvedThreadCount: 0,
      copilotConvergenceOk: true,
      copilotReviewRequestStatus,
      draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
      draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
      preApprovalGate: gate({ visible: false }),
      preApprovalGateMarker: gate({ visible: false }),
    });

    assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  });
}

// #1472 control: the round-cap exemption above is scoped to the grant's own
// shape (gateBoundary pre_approval_gate_window) via isRoundCapReachedCleanGrant
// — it must NOT blanket-exempt every round_cap_reached result. When the same
// facts instead reach FINAL_APPROVAL_READY (preApprovalGate already clean on
// the current head), the next step is human approval, a terminal claim held
// to the conservative default: the guard still fires there, and the state
// self-heals next cycle once the interpreter re-classifies the snapshot as
// ROUND_CAP_CLEAN_FALLBACK (whose exemption is boundary-independent).
test("round_cap_reached reaching final_approval_ready (not the window shape) still guards a lingering copilotReviewRequestStatus:requested (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    copilotReviewRequestStatus: "requested",
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "29aa40b7", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true }),
  });

  assert.equal(result.gateBoundary, PR_CHECKPOINT.POST_DRAFT_EXTERNAL_REVIEW);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL));
});

const capBase = {
  draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
  draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
  pr: 3000,
  currentHeadSha: "8bc050da9deadbeef",
  prDraft: false,
  lifecycleState: STATE.ROUND_CAP_REACHED,
  loopDisposition: DISPOSITION.BLOCKED,
  copilotReviewRoundCount: 2,
  maxCopilotRounds: 2,
  preApprovalGate: gate({ visible: false }),
  preApprovalGateMarker: gate({ visible: false }),
};

// GATE-EXEC-ROUND-CAP-THREAD-ROUTE: past the cap, unresolved threads route to fix/reply-resolve, never a new Copilot cycle.
test("round_cap_reached with unresolved threads routes to feedback fix and reply/resolve (#3002 AC1)", () => {
  const result = evaluatePrGateCoordination({ ...capBase, ciStatus: "success", unresolvedThreadCount: 4 });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK));
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /no new Copilot cycle/);
  assert.equal(result.loopDisposition, DISPOSITION.UNRESOLVED_FEEDBACK);
});

test("round_cap_reached with failing CI and unresolved threads still routes to the thread fix without claiming pre_approval follows (#3002)", () => {
  const result = evaluatePrGateCoordination({ ...capBase, ciStatus: "failure", unresolvedThreadCount: 2 });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  assert.equal(result.loopDisposition, DISPOSITION.UNRESOLVED_FEEDBACK);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert.match(result.reason, /CI at the head is failure; it must also be green/);
  assert.doesNotMatch(result.reason, /green CI and Copilot convergence/);
});

test("round_cap_reached with threads resolved and green CI allows run_pre_approval_gate (pre-existing grant check, passes pre-fix; not #3002 regression evidence)", () => {
  const result = evaluatePrGateCoordination({
    ...capBase,
    ciStatus: "success",
    unresolvedThreadCount: 0,
    copilotConvergenceOk: true,
    draftGate: gate({ visible: true, headSha: "7e0e303b", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "7e0e303b", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
});

// GATE-EXEC-ROUND-CAP-THREAD-ROUTE: stale gate act threads alone leave the cap thread count.
test("round_cap_reached with only stale gate act threads and green CI allows run_pre_approval_gate", () => {
  const result = evaluatePrGateCoordination({ ...capBase, ciStatus: "success", unresolvedThreadCount: 2, staleGateRoundThreadsOnly: true, copilotConvergenceOk: true });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.doesNotMatch(result.reason, /zero unresolved threads/);
  assert.doesNotMatch(result.gateEvidenceNote, /zero unresolved threads/);
  assert.match(result.gateEvidenceNote, /only 2 open stale gate act thread\(s\)/);
});

test("round_cap_reached with only stale gate act threads and failing CI keeps the failing-CI remedy", () => {
  const result = evaluatePrGateCoordination({ ...capBase, ciStatus: "failure", unresolvedThreadCount: 2, staleGateRoundThreadsOnly: true });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /failing CI/);
  assert.doesNotMatch(result.reason, /zero unresolved threads/);
  assert.match(result.reason, /only 2 open stale gate act thread\(s\)/);
});

test("round_cap_reached with only stale gate act threads and pending CI waits for CI", () => {
  const result = evaluatePrGateCoordination({ ...capBase, ciStatus: "pending", unresolvedThreadCount: 2, staleGateRoundThreadsOnly: true });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /only left-out stale gate act threads/);
});

const operatorClosedCap = (ciStatus) => evaluatePrGateCoordination({ ...capBase, ciStatus, unresolvedThreadCount: 2, operatorClosedGateThreadsOnly: true, copilotConvergenceOk: true });
const assertOperatorClosedWording = (text) => {
  assert.match(text, /operator-closed gate thread/);
  assert.doesNotMatch(text, /zero unresolved threads|stale/);
};

test("round_cap_reached with only operator-closed gate threads and green CI allows run_pre_approval_gate", () => {
  const result = operatorClosedCap("success");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assertOperatorClosedWording(result.reason);
  assertOperatorClosedWording(result.gateEvidenceNote);
});

test("round_cap_reached with only operator-closed gate threads and failing CI keeps the failing-CI remedy", () => {
  const result = operatorClosedCap("failure");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /failing CI.*fix the failing required check/);
  assertOperatorClosedWording(result.reason);
});

test("round_cap_reached with only operator-closed gate threads and pending CI waits for CI", () => {
  const result = operatorClosedCap("pending");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assertOperatorClosedWording(result.reason);
});

test("round_cap_reached with operator-closed gate threads still blocks await_final_human_approval on a clean current-head pre_approval_gate", () => {
  const result = evaluatePrGateCoordination({
    ...capBase,
    ciStatus: "success",
    unresolvedThreadCount: 2,
    operatorClosedGateThreadsOnly: true,
    copilotConvergenceOk: true,
    preApprovalGate: gate({ visible: true, headSha: "8bc050da9deadbeef", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "8bc050da9deadbeef", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
});

test("round_cap_reached with an unknown thread count and the stale-only fact never opens run_pre_approval_gate", () => {
  const { unresolvedThreadCount, ...rest } = capBase;
  const result = evaluatePrGateCoordination({ ...rest, ciStatus: "success", copilotConvergenceOk: true, staleGateRoundThreadsOnly: true });
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("round_cap_reached with threads that are not only stale gate act threads routes to feedback fix", () => {
  const result = evaluatePrGateCoordination({ ...capBase, ciStatus: "success", unresolvedThreadCount: 2, staleGateRoundThreadsOnly: false, copilotConvergenceOk: true });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("round_cap_reached with stale gate act threads still blocks await_final_human_approval on a clean current-head pre_approval_gate", () => {
  const result = evaluatePrGateCoordination({
    ...capBase,
    ciStatus: "success",
    unresolvedThreadCount: 2,
    staleGateRoundThreadsOnly: true,
    copilotConvergenceOk: true,
    preApprovalGate: gate({ visible: true, headSha: "8bc050da9deadbeef", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "8bc050da9deadbeef", verdict: "clean", contractComplete: true }),
  });
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
});

for (const ciStatus of ["pending", "none"]) {
  test(`round_cap_reached with ${ciStatus} CI and zero threads waits for CI instead of report_blocked (#3002)`, () => {
    const result = evaluatePrGateCoordination({ ...capBase, ciStatus, unresolvedThreadCount: 0 });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
    assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
    assert(result.reason.includes("8bc050da9deadbeef") && result.reason.includes(ciStatus));
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  });

  test(`round_cap_reached with ${ciStatus} CI and unresolved threads routes to the thread fix and keeps wait_for_ci allowed (#3002 PR 3000 shape)`, () => {
    const result = evaluatePrGateCoordination({ ...capBase, ciStatus, unresolvedThreadCount: 4 });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
    assert.equal(result.loopDisposition, DISPOSITION.UNRESOLVED_FEEDBACK);
    assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK));
    assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS));
    assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.WAIT_FOR_CI));
    assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
  });
}

test("the unmappable-state default names the lifecycle state and an agent-runnable action (#3002 AC3)", () => {
  const result = evaluatePrGateCoordination({ ...capBase, lifecycleState: "no_such_state", ciStatus: "success", unresolvedThreadCount: 0, copilotConvergenceOk: true });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /no_such_state/);
  assert.match(result.reason, /cli\/index\.mjs loop startup --pr /);
});

test("round_cap_reached with CI not required takes the thread route on pending CI and does not demand green CI (#3002)", () => {
  const result = evaluatePrGateCoordination({ ...capBase, preApprovalRequireCi: false, ciStatus: "pending", unresolvedThreadCount: 2 });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  assert.match(result.reason, /Copilot convergence, or no current-head Copilot review, open the `run_pre_approval_gate` route; CI is not required/);
  assert.doesNotMatch(result.reason, /must also be green/);
});

test("round_cap_reached with non-green CI stays blocked exactly as today even with zero unresolved threads (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "failure",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    unresolvedThreadCount: 0,
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("round_cap_reached with an unknown unresolved-thread count fails closed and stays blocked (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    // unresolvedThreadCount intentionally omitted — unknown must not be
    // coerced to "clean".
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("round_cap_reached with a non-integer unresolved-thread count fails closed and stays blocked (#1472)", () => {
  const result = evaluatePrGateCoordination({
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prDraft: false,
    lifecycleState: STATE.ROUND_CAP_REACHED,
    loopDisposition: DISPOSITION.BLOCKED,
    ciStatus: "success",
    copilotReviewRoundCount: 2,
    maxCopilotRounds: 2,
    // A fractional count must be treated as unknown (null), never floored to
    // 0 — flooring would satisfy the grant's zero-threads precondition.
    unresolvedThreadCount: 0.5,
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });

  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.REPORT_BLOCKED));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

// #1472 reachability: the ROUND_CAP_REACHED grant branch above is a defensive
// gate-entry re-check, not a path the interpreter's own routing is expected to
// take. Prove the equivalence the branch's comment claims: for every
// combination of facts where the evaluator's branch would grant gate entry
// (zero unresolved threads, CI predicate satisfied), copilot-loop-state's
// interpreter — fed the SAME facts at the SAME round cap — already classifies
// the snapshot as ROUND_CAP_CLEAN_FALLBACK, never ROUND_CAP_REACHED. So the
// branch's guard (effectiveLifecycleState === ROUND_CAP_REACHED) and its own
// grant condition can never both be true from facts a real caller reads
// straight off the interpreter; the two predicates cannot silently drift
// apart without this test catching it.
test("round_cap_reached grant branch and copilot-loop-state's round-cap fallback agree on identical facts (#1472)", () => {
  const ciStatuses = ["success", "failure", "pending", "none", "crediblyGreen"];
  const requireCiOptions = [true, false];
  const threadCounts = [0, 1, 3];
  const roundCap = { copilotReviewRoundCount: 5, maxCopilotRounds: 5 };

  let checked = 0;
  let grantedCount = 0;
  for (const ciStatus of ciStatuses) {
    for (const preApprovalRequireCi of requireCiOptions) {
      for (const unresolvedThreadCount of threadCounts) {
        checked += 1;
        const evaluated = evaluatePrGateCoordination({
          pr: 1472,
          currentHeadSha: "29aa40b7deadbeef",
          prDraft: false,
          lifecycleState: STATE.ROUND_CAP_REACHED,
          loopDisposition: DISPOSITION.BLOCKED,
          ciStatus,
          preApprovalRequireCi,
          ...roundCap,
          unresolvedThreadCount,
          copilotConvergenceOk: true,
          draftGate: gate({ visible: true, headSha: "29aa40b7", verdict: "clean" }),
          draftGateMarker: gate({ visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true }),
          preApprovalGate: gate({ visible: false }),
          preApprovalGateMarker: gate({ visible: false }),
        });
        const granted = evaluated.nextAction === PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE
          || evaluated.nextAction === PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL;
        if (granted) grantedCount += 1;

        const interpreted = interpretLoopState({
          prExists: true,
          prNumber: 1472,
          copilotReviewRequestStatus: "none",
          copilotReviewPresent: true,
          copilotReviewOnCurrentHead: false,
          unresolvedThreadCount,
          actionableThreadCount: unresolvedThreadCount,
          ...roundCap,
          ciStatus,
        }, { maxCopilotRounds: roundCap.maxCopilotRounds, preApprovalRequireCi });

        const context = JSON.stringify({ ciStatus, preApprovalRequireCi, unresolvedThreadCount });
        if (granted) {
          assert.equal(
            interpreted.state,
            STATE.ROUND_CAP_CLEAN_FALLBACK,
            `evaluator granted gate entry but interpreter did not classify identical facts as round_cap_clean_fallback for ${context}`,
          );
        }
        if (interpreted.state === STATE.ROUND_CAP_REACHED) {
          assert.equal(
            granted,
            false,
            `interpreter hard-stopped at round_cap_reached but the evaluator granted gate entry on identical facts for ${context}`,
          );
        }
      }
    }
  }
  assert.ok(checked > 0);
  // #1472 (round-2 sweep defer, closed here): a vacuous sweep (e.g. the grant
  // becoming unreachable) would still pass every assertion above — pin that
  // at least one fact combination actually grants, so a future change that
  // silently makes the grant unreachable fails this test.
  assert.ok(grantedCount > 0, "sweep never exercised a granted case — the round_cap_reached grant may have become unreachable");
});

// #1472: general contract invariant, across every lifecycle state the
// evaluator can be handed and a broad sweep of companion signals — the
// synthesized nextAction must always be a member of allowedNextActions and
// never a member of forbiddenActions. Forward-drift guard: no committed
// evaluator version violates this matrix (the pre-fix round_cap_reached shape
// returned a self-consistent report_blocked), but a future return statement
// naming a nextAction without granting it in allowedNextActions (or while
// forbidding it) is exactly the shape upsert-checkpoint-verdict.mjs cannot
// act on, so the sweep pins the invariant against regression.
test("contract: nextAction is always allowed and never forbidden, across every lifecycle state (#1472)", () => {
  const lifecycleStates = Object.values(STATE);
  const ciStatuses = ["success", "failure", "pending", "none", "crediblyGreen"];
  const draftGateFixtures = [
    gate({ visible: false }),
    gate({ visible: true, headSha: "abc12345", verdict: "clean" }),
  ];
  const preApprovalGateFixtures = [
    gate({ visible: false }),
    gate({ visible: true, headSha: "abc12345", verdict: "clean" }),
  ];
  const unresolvedThreadCounts = [0, 1, undefined];
  const prDrafts = [true, false];
  const roundCapCombos = [
    { copilotReviewRoundCount: 0, maxCopilotRounds: 5 },
    { copilotReviewRoundCount: 5, maxCopilotRounds: 5 },
  ];

  let checked = 0;
  for (const lifecycleState of lifecycleStates) {
    for (const ciStatus of ciStatuses) {
      for (const draftGateFixture of draftGateFixtures) {
        for (const preApprovalGateFixture of preApprovalGateFixtures) {
          for (const unresolvedThreadCount of unresolvedThreadCounts) {
            for (const prDraft of prDrafts) {
              for (const { copilotReviewRoundCount, maxCopilotRounds } of roundCapCombos) {
                const result = evaluatePrGateCoordination({
                  pr: 1,
                  currentHeadSha: "abc123456789",
                  prDraft,
                  lifecycleState,
                  ciStatus,
                  copilotReviewRoundCount,
                  maxCopilotRounds,
                  unresolvedThreadCount,
                  draftGate: draftGateFixture,
                  draftGateMarker: draftGateFixture.visible
                    ? { ...draftGateFixture, contractComplete: true }
                    : draftGateFixture,
                  preApprovalGate: preApprovalGateFixture,
                  preApprovalGateMarker: preApprovalGateFixture.visible
                    ? { ...preApprovalGateFixture, contractComplete: true }
                    : preApprovalGateFixture,
                });
                checked += 1;
                const context = JSON.stringify({ lifecycleState, ciStatus, unresolvedThreadCount, prDraft, copilotReviewRoundCount, maxCopilotRounds });
                assert.ok(
                  result.allowedNextActions.includes(result.nextAction),
                  `nextAction "${result.nextAction}" missing from allowedNextActions for ${context}`,
                );
                assert.ok(
                  !result.forbiddenActions.includes(result.nextAction),
                  `nextAction "${result.nextAction}" present in forbiddenActions for ${context}`,
                );
              }
            }
          }
        }
      }
    }
  }
  assert.ok(checked > 0);
});

// The fixer-disposition boundary is advisory (ADR 0155): the evaluator ignores a fixerDisposition input.
test("an incomplete fixerDisposition input never changes the evaluator result", () => {
  const input = {
    pr: 1975,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    copilotReviewRequestStatus: "none",
    unresolvedThreadCount: 0,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  };
  for (const failedStep of ["missing_from_handoff", "commit_not_contained", "reply_missing", "not_resolved", "not_verified", "result_predates_pull"]) {
    const fixerDisposition = { complete: false, incomplete: [{ threadId: "T1", expectedCommit: "abc1234", failedStep }] };
    assert.deepEqual(evaluatePrGateCoordination({ ...input, fixerDisposition }), evaluatePrGateCoordination(input));
  }
});

// A ready PR whose head advanced past a clean draft_gate recorded on an older
// head must never be steered back into draft_gate: the draft gate is a
// historical receipt, so the new head takes a Copilot re-request.
test("a ready PR with an advanced head re-requests Copilot review and never advertises run_draft_gate", () => {
  const readyState = evaluatePrGateCoordination({
    pr: 2450,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha: "0ld1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "0ld1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate(),
    preApprovalGateMarker: gate(),
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
  });

  assert.equal(readyState.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  assert(!readyState.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
});

// ADR-TRIPWIRE-EARLY-SURFACE
const ADR_BLOCK = {
  outcome: "block", satisfiedBy: null, triggers: [{ type: "contract-doc", path: "skills/docs/x-contract.md" }],
  reasons: ["x"], remedies: [...ADR_TRIPWIRE_REMEDIES],
};
const SIZE_BLOCK = { outcome: "block", wholeLogicLoc: 1961, thresholds: { absoluteHardLoc: 2000 }, reasons: ["over"] };
function draftAt({ clean, ...extra }) {
  const verdictGate = clean
    ? [gate({ visible: true, headSha: "abc1234", verdict: "clean" }), gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true })]
    : [gate(), gate()];
  return evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftGate: verdictGate[0],
    draftGateMarker: verdictGate[1],
    ...extra,
  });
}

test("early surface: a tripwire block stops the next draft_gate round, combined with a size block, without clean draft evidence", () => {
  const result = draftAt({ clean: false, adrTripwire: ADR_BLOCK, sizeBudget: SIZE_BLOCK });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.equal(result.adrTripwire.outcome, "block");
  assert.deepEqual(result.adrTripwire.remedies, ADR_TRIPWIRE_REMEDIES);
  assert.equal(result.sizeBudget.outcome, "block");
  assert.match(result.reason, /decision record/u);
  assert.match(result.reason, /adr-tripwire:allow/u);
});

test("early surface: a tripwire block alone stops the next draft_gate round and names the recovery remedies", () => {
  const result = draftAt({ clean: false, adrTripwire: ADR_BLOCK });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE);
  assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE]);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /decision record/u);
  assert.match(result.reason, /adr-tripwire:allow/u);
});

test("early surface: a tripwire pass without clean draft evidence routes to run_draft_gate again", () => {
  const result = draftAt({ clean: false, adrTripwire: { ...ADR_BLOCK, outcome: "pass", satisfiedBy: "decision_record", remedies: [] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
});

test("early surface: a size budget block alone stays advisory without clean draft evidence", () => {
  const result = draftAt({ clean: false, sizeBudget: SIZE_BLOCK });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert.equal(result.sizeBudget.outcome, "block");
});

test("early surface: an unknown tripwire outcome alone stays advisory without clean draft evidence", () => {
  const result = draftAt({ clean: false, adrTripwire: { outcome: "unknown", satisfiedBy: null, triggers: [], reasons: [], remedies: [] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert.equal(result.adrTripwire.outcome, "unknown");
});

test("early surface: a tripwire block leaves every other draft route unchanged, for example wait_for_ci", () => {
  const result = draftAt({ clean: false, adrTripwire: ADR_BLOCK, ciStatus: "pending" });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert.equal(result.adrTripwire.outcome, "block");
});

test("early surface: tripwire block at the ready boundary resolves through the operator", () => {
  const result = draftAt({ clean: true, adrTripwire: ADR_BLOCK });
  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /decision record/u);
  assert.match(result.reason, /adr-tripwire:allow/u);

  const satisfied = draftAt({ clean: true, adrTripwire: { ...ADR_BLOCK, outcome: "pass", satisfiedBy: "waiver", remedies: [] } });
  assert.equal(satisfied.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
});

test("early surface: unknown tripwire at the ready boundary reports blocked and names git fetch origin", () => {
  const result = draftAt({ clean: true, adrTripwire: { outcome: "unknown", satisfiedBy: null, triggers: [], reasons: [], remedies: [] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /git fetch origin/u);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("early surface: a size budget block at the ready boundary reports blocked with the evidence reason", () => {
  const result = draftAt({ clean: true, sizeBudget: SIZE_BLOCK });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.lifecycleState, STATE.BLOCKED_NEEDS_USER_DECISION);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /size budget blocks this head/u);
  assert.match(result.reason, new RegExp(SIZE_BLOCK.reasons[0], "u"));
  assert.doesNotMatch(result.reason, /waive/u);
  assert.equal("RESOLVE_SIZE_BUDGET" in PR_CHECKPOINT_ACTION, false);
});

test("early surface: a size budget escalate stays advisory and never stops the ready flip", () => {
  const result = draftAt({ clean: true, sizeBudget: { outcome: "escalate", wholeLogicLoc: 2500, thresholds: {}, reasons: ["whole-PR logic LOC (2500) exceeds absoluteHardLoc (2000); escalating review requirements"] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
});

test("early surface: a combined tripwire and size block names both decisions in one reason", () => {
  const result = draftAt({ clean: true, adrTripwire: ADR_BLOCK, sizeBudget: SIZE_BLOCK });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /ADR tripwire/u);
  assert.match(result.reason, /size budget/u);
});

test("early surface: passing outcomes and non-draft PRs change nothing", () => {
  const pass = draftAt({ clean: true, adrTripwire: { ...ADR_BLOCK, outcome: "pass", remedies: [] }, sizeBudget: { ...SIZE_BLOCK, outcome: "pass" } });
  assert.equal(pass.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  const ready = draftAt({ clean: true, prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK, adrTripwire: ADR_BLOCK });
  assert.equal(ready.adrTripwire, undefined);
});

test("early surface: an unknown size budget alone reports blocked", () => {
  const result = draftAt({ clean: true, sizeBudget: buildSizeBudgetField(null) });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /size budget outcome is unknown/u);
});

test("early surface: an unexpected size budget outcome maps to unknown", () => {
  assert.equal(buildSizeBudgetField({ outcome: "error" }).outcome, "unknown");
});

test("early surface: an unexpected tripwire outcome maps to unknown with no remedies", () => {
  const field = buildAdrTripwireField({ outcome: "error" });
  assert.equal(field.outcome, "unknown");
  assert.deepEqual(field.remedies, []);
});

const SIZE_ESCALATE = { outcome: "escalate", wholeLogicLoc: null, thresholds: {}, waivable: false, reasons: ["near"] };

test("early surface: size escalate is advisory in a draft round without clean draft evidence", () => {
  const result = draftAt({ clean: false, sizeBudget: SIZE_ESCALATE });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  assert.equal(result.sizeBudget.outcome, "escalate");
});

test("early surface: size escalate is advisory at the ready boundary and reports the field", () => {
  const result = draftAt({ clean: true, sizeBudget: SIZE_ESCALATE });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert.equal(result.sizeBudget.outcome, "escalate");
});

test("early surface: size escalate combined with ADR block or unknown keeps the ADR precedence", () => {
  const block = draftAt({ clean: true, adrTripwire: ADR_BLOCK, sizeBudget: SIZE_ESCALATE });
  assert.equal(block.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE);
  const unknown = draftAt({ clean: true, adrTripwire: { outcome: "unknown", satisfiedBy: null, triggers: [], reasons: [], remedies: [] }, sizeBudget: SIZE_ESCALATE });
  assert.equal(unknown.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
});

// A carried draft_gate marker (ADR 0186): headSha is the current head, carriedFrom names the origin head.
function carriedDraftAt(ciStatus) {
  const head = "abc123456789";
  return evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: head,
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.PENDING,
    ciStatus,
    draftGateRequireCi: true,
    draftGate: gate({ visible: true, headSha: head, verdict: "clean" }),
    draftGateMarker: { ...gate({ visible: true, headSha: head, verdict: "clean", contractComplete: true }), carriedFrom: "def123456789" },
  });
}

test("carried draft_gate marker with pending CI waits for CI and forbids mark-ready", () => {
  const result = carriedDraftAt("pending");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /carried from an earlier head/u);
  assert.match(result.reason, /mark-ready/u);
});

test("carried draft_gate marker with failing CI reports blocked and forbids mark-ready", () => {
  const result = carriedDraftAt("failure");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert.match(result.reason, /mark-ready/u);
});

test("round_cap_reached with failing or credibly green required CI and zero threads names a fact-matched remedy (#3002 AC3)", () => {
  for (const [ciStatus, remedy] of [["failure", /fix the failing required check/], ["crediblyGreen", /wait-pr-checks\.mjs/]]) {
    const result = evaluatePrGateCoordination({ ...capBase, ciStatus, unresolvedThreadCount: 0 });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert.match(result.reason, /round_cap_reached/);
    assert(result.reason.includes("8bc050da9deadbeef"));
    assert.match(result.reason, remedy);
    assert.doesNotMatch(result.reason, /loop startup/);
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  }
});

// Issue 3105 slice 1: report_blocked results name a decision owner or a runnable remedy.
test("title-marker block carries an agentRemedy that edits the title without the marker", () => {
  const result = evaluatePrGateCoordination({
    repo: "o/r",
    pr: 842,
    currentHeadSha: "abc123456789",
    ciStatus: "success",
    prDraft: false,
    lifecycleState: STATE.PR_READY_NO_FEEDBACK,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    reviewMode: "internal_only",
    prTitle: "[WIP] add authentication flow",
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  assert.equal(result.lifecycleState, "title_marker_blocked");
  assert.equal(
    result.agentRemedy.command,
    "node <dev-loops-package-root>/cli/index.mjs pr edit --repo o/r --pr 842 --title 'add authentication flow'",
  );
  assert.equal(result.blockedOn, undefined);
});

test("blocked lifecycle state carries blockedOn operator_decision", () => {
  const result = evaluatePrGateCoordination({
    pr: 5,
    currentHeadSha: "abc123456789",
    prDraft: false,
    lifecycleState: STATE.BLOCKED_NEEDS_USER_DECISION,
    loopDisposition: DISPOSITION.BLOCKED,
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
});

test("failing-CI block names the CI-fix route (issue 3414)", () => {
  const result = evaluatePrGateCoordination({
    repo: "o/r",
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "failure",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.blockedOn, undefined);
  assert.match(result.agentRemedy.command, /wait-pr-checks\.mjs --repo o\/r --pr 266 --timeout 0/);
  assert.match(renderCliText(result.agentRemedy.command, { env: { CLAUDECODE: "1" } }), /^dev-loops-run --repo-root <checkout> scripts\/github\/wait-pr-checks\.mjs /);
  assert.match(renderCliText(result.agentRemedy.command, { env: {} }), /^node <dev-loops-package-root>\/scripts\/github\/wait-pr-checks\.mjs /);
});

test("draft round-cap refusal without a failure condition names the operator (ADR 0255)", () => {
  const result = evaluatePrGateCoordination({
    pr: 9,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    draftRoundRefused: true,
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  assert.equal(result.agentRemedy, undefined);
});

test("3105 AC15: a posted findings_present draft_gate verdict with an open act list and no blocker routes to the fixer", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict };
  const fixer = `node <dev-loops-package-root>/scripts/loop/emit-fixer-work-order.mjs --repo o/r --pr 9 --head-sha ${head} --phase full --act-list-file <judge-pass --out> --gate draft_gate --harness <claude|pi|codex>`;
  // PR 3221 (round 2, 5 act items) and PR 3239 (cap round, no high, no fixer pass); the PR 3234 stale-base shape is the detector case.
  // A round up to the ceiling (PR 3221) routes to the fixer; a draft round past the two scoped rounds never does (GATE-EXEC-CAP-BRAKES).
  const result = evaluatePrGateCoordination({ ...base, draftOpenActList: { headSha: head, openActCount: 5, blockers: [] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
  assert.equal(result.agentRemedy.command, fixer);
  assert.match(result.agentRemedy.summary, /apply each `prBodyItems` entry the emitter prints with scripts\/github\/edit-pr\.mjs \(GATE-EXEC-THREAD-DISPOSITION\)/);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  const open = { headSha: head, openActCount: 2, blockers: [] };
  // The head's act list of round cap+2 still routes to the fixer although the next round is refused; the refusal shows at the next head.
  const toFixer = evaluatePrGateCoordination({ ...base, draftRoundRefused: true, draftOpenActList: open });
  assert.equal(toFixer.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, toFixer.reason);
  const empty = evaluatePrGateCoordination({ ...base, draftRoundRefused: true });
  assert.match(empty.recovery, /no longer clears.*maxReviewRounds.*retiring/);
  const refused = evaluatePrGateCoordination({ ...base, draftRoundRefused: true, draftRefusedItems: ["abcdef0123456789"] });
  assert.deepEqual({ next: refused.nextAction, on: refused.blockedOn, remedy: refused.agentRemedy }, { next: PR_CHECKPOINT_ACTION.REPORT_BLOCKED, on: BLOCKED_ON.OPERATOR_DECISION, remedy: undefined });
  assert.match(refused.reason, /operator focus item whose decision names the open act items by fingerprint, passed as --operator-focus-file <path> to loop gate-coordination, write-gate-context\.mjs, upsert-checkpoint-verdict\.mjs and emit-fixer-work-order\.mjs/);
  assert.match(refused.reason, /allows one more scoped round once; a round after it is refused again, and the operator raises `gates\.<draft\|preApproval>\.maxReviewRounds`/);
  const named = evaluatePrGateCoordination({ ...base, draftRoundRefused: true, draftRefusedItems: ["abcdef0123456789", "0123456789abcdef"] });
  assert.match(named.reason, /Open act items: abcdef0123456789, 0123456789abcdef\./);
  // A blocked verdict with no blocker and no operator clear is no act-list verdict, so the act list never changes its routing.
  const blockedVerdict = { ...verdict, verdict: "blocked" };
  const blockedInput = { ...base, draftGate: blockedVerdict, draftGateMarker: blockedVerdict };
  const blocked = evaluatePrGateCoordination({ ...blockedInput, draftOpenActList: open });
  assert.equal(blocked.nextAction, evaluatePrGateCoordination(blockedInput).nextAction, blocked.reason);
  assert.equal(blocked.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, blocked.reason);
});

test("a refused round names the grant question of the refused round with the current head, a posted round past the ceiling names the grant of the round after the fix push, and an unusable key adds the key recovery", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict };
  const refused = evaluatePrGateCoordination({ ...base, draftRoundRefused: true, draftRefusedItems: ["abcdef0123456789"], roundGrant: { round: 5, keyProblem: null } });
  assert.equal(refused.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(refused.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  assert.ok(refused.reason.includes(`\`Grant draft_gate round 5 for o/r PR #9 at head ${head}?\``), refused.reason);
  assert.match(refused.reason, /Keyless exit: without the hook key \(a keyless Pi or Codex host, the CI gate-evidence runner\) the operator raises `gates\.<draft\|preApproval>\.maxReviewRounds` \(`0` disables the ceiling\), or passes an operator focus file/);
  const spent = evaluatePrGateCoordination({ ...base, draftRoundRefused: true, draftFocusSpent: true, draftRefusedItems: ["abcdef0123456789"], roundGrant: { round: 6, keyProblem: "approval key is 3 bytes, not exactly 32" } });
  assert.ok(spent.reason.includes(`\`Grant draft_gate round 6 for o/r PR #9 at head ${head}?\``));
  assert.doesNotMatch(spent.reason, /or passes an operator focus file/);
  assert.match(spent.reason, /The hook key is unusable \(approval key is 3 bytes, not exactly 32\)\. Recovery: the approval key or directory is unusable/);
  const bare = evaluatePrGateCoordination({ ...base, draftRoundRefused: true, draftRefusedItems: ["abcdef0123456789"] });
  assert.doesNotMatch(bare.reason, /Grant exit:/, "no refused round, no filled question");
  const blockedVerdict = { ...verdict, verdict: "blocked" };
  const floor = { kind: "round_cap_reached", reason: "new_act", item: "[high] forged approval (new_act)" };
  const posted = evaluatePrGateCoordination({ ...base, draftGate: blockedVerdict, draftGateMarker: blockedVerdict, capBrakes: { gate: "draft_gate", round: 5, cap: 2, items: ["abcdef0123456789 [high] forged approval"] }, draftOpenActList: { headSha: head, openActCount: 1, blockers: [floor] } });
  assert.equal(posted.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(posted.recovery, /`Grant draft_gate round 6 for o\/r PR #9 at head <40-hex>\?`/);
});

test("security floor: a security high past the cap round reports blocked on the operator, and an operator focus decision routes it to the fixer", () => {
  const head = "ab".repeat(20);
  const blockedVerdict = { visible: true, headSha: head, verdict: "blocked", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: blockedVerdict, draftGateMarker: blockedVerdict };
  const floor = { kind: "round_cap_reached", reason: "new_act", item: "[high] forged approval (new_act)" };
  // The poster composes blocked for a round with a security-floor blocker (upsert-checkpoint-verdict.mjs), so that is the posted verdict the stop reads.
  const stopped = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "draft_gate", round: 3, cap: 2 }, draftOpenActList: { headSha: head, openActCount: 1, blockers: [floor] } });
  assert.deepEqual({ next: stopped.nextAction, on: stopped.blockedOn }, { next: PR_CHECKPOINT_ACTION.REPORT_BLOCKED, on: BLOCKED_ON.OPERATOR_DECISION });
  assert.match(stopped.reason, /forged approval/);
  assert.match(stopped.reason, /--operator-focus-file <path> with a decision for every open act fingerprint of the latest closed round to loop gate-coordination, write-gate-context\.mjs, upsert-checkpoint-verdict\.mjs and emit-fixer-work-order\.mjs/);
  assert.doesNotMatch(stopped.reason, /round cap \(ADR 0208\)/);
  const named = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "draft_gate", round: 3, cap: 2, items: ["abcdef0123456789 [high] forged approval"] }, draftOpenActList: { headSha: head, openActCount: 1, blockers: [floor] } });
  assert.equal(named.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, named.reason);
  assert.match(named.reason, /Open act fingerprints: abcdef0123456789\./);
  const closed = { ...floor, reason: "severity_disagreement", item: "[high] rejected (severity_disagreement)" };
  for (const round of [2, 3]) {
    const blocked = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "draft_gate", round, cap: 2 }, draftOpenActList: { headSha: head, openActCount: 1, blockers: round === 2 ? [closed] : [floor, closed] } });
    assert.equal(blocked.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
    assert.match(blocked.reason, /rejected/);
    assert.doesNotMatch(blocked.reason, /--operator-focus-file/);
  }
  // A findings_present verdict with the same blocker takes the same exit.
  const posted = { ...blockedVerdict, verdict: "findings_present" };
  assert.equal(evaluatePrGateCoordination({ ...base, draftGate: posted, draftGateMarker: posted, draftOpenActList: { headSha: head, openActCount: 1, blockers: [floor] } }).nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  const cleared = evaluatePrGateCoordination({ ...base, draftOpenActList: { headSha: head, openActCount: 1, blockers: [], operatorCleared: true } });
  assert.equal(cleared.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, cleared.reason);
});

test("an act-list fix pass pushed in the full phase routes the pushed head to the next gate round from an input that carries no delta-record field", () => {
  const reviewed = "ab".repeat(20);
  const pushed = "cd".repeat(20);
  const verdict = { visible: true, headSha: reviewed, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict };
  const atReviewedHead = evaluatePrGateCoordination({ ...base, currentHeadSha: reviewed, draftOpenActList: { headSha: reviewed, openActCount: 2, blockers: [] } });
  assert.equal(atReviewedHead.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, atReviewedHead.reason);
  assert.match(atReviewedHead.agentRemedy.command, /--phase full /);
  // The fixer pushed a new head: no verdict stands at it, so the next step is the gate round. The evaluator is pure, so the input itself must carry no delta-record field.
  const pushedInput = { ...base, currentHeadSha: pushed };
  assert.deepEqual(Object.keys(pushedInput).filter((key) => /delta/i.test(key)), []);
  const atPushedHead = evaluatePrGateCoordination(pushedInput);
  assert.equal(atPushedHead.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, atPushedHead.reason);
});

test("3309: a cap-round body-only act list routes to the converged post, never the fixer; a clean converged verdict ends the block", async () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict };
  const result = evaluatePrGateCoordination({ ...base, draftOpenActList: { headSha: head, openActCount: 2, blockers: [], bodyOnly: true } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.match(result.agentRemedy.command, /^node <dev-loops-package-root>\/cli\/index\.mjs gate upsert-verdict --repo o\/r --pr 9 .*--converged-json/);
  assert.equal(result.agentRemedy.command, `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict --repo o/r --pr 9 --gate draft_gate --verdict clean --head-sha ${head} --findings-ledger '<draft_gate ledger of the act list round>' --findings-summary '<text>' --next-action "mark ready for review" --execution-mode fanout_fanin --converged-json '<path to a file holding { fixerCommit, actList, bodyOnly: true }>'`);
  // The filled command parses: every flag the CLI requires on draft_gate is present and --converged-json takes a path.
  const { parseUpsertCheckpointVerdictCliArgs } = await import("../../../scripts/github/upsert-checkpoint-verdict.mjs");
  const parsed = parseUpsertCheckpointVerdictCliArgs(["--repo", "o/r", "--pr", "9", "--gate", "draft_gate", "--verdict", "clean", "--head-sha", head, "--findings-ledger", "ledger.json", "--findings-summary", "converged", "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin", "--converged-json", "converged.json"]);
  assert.equal(parsed.convergedJson, "converged.json");
  // A BEHIND draft PR at the cap merges the base first: the GitHub mergeStateStatus BEHIND route requires it.
  const behind = evaluatePrGateCoordination({ ...base, mergeStateStatus: "BEHIND", mergeable: "MERGEABLE", draftOpenActList: { headSha: head, openActCount: 2, blockers: [], bodyOnly: true } });
  assert.equal(behind.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS, behind.reason);
  // At the base-merge head the carried list (the cap head A) names the post with --head-sha A and fixerCommit A.
  const merged = "cd".repeat(20);
  const carried = evaluatePrGateCoordination({ ...base, currentHeadSha: merged, draftOpenActList: { headSha: head, carriedToHead: merged, openActCount: 2, blockers: [], bodyOnly: true } });
  assert.equal(carried.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, carried.reason);
  assert.match(carried.agentRemedy.command, new RegExp(`--head-sha ${head} .*\\{ fixerCommit \\(${head}\\), actList, bodyOnly: true \\}`));
  // The carry needs a findings_present marker at the cap head A and a carriedToHead equal to the current head; any other shape never names the converged post.
  const carriedList = { headSha: head, carriedToHead: merged, openActCount: 2, blockers: [], bodyOnly: true };
  const otherHead = { ...verdict, headSha: "ef".repeat(20) };
  const cleanMarker = { ...verdict, verdict: "clean" };
  for (const [name, input] of [
    ["a marker at another head", { ...base, currentHeadSha: merged, draftGate: otherHead, draftGateMarker: otherHead, draftOpenActList: carriedList }],
    ["a clean marker", { ...base, currentHeadSha: merged, draftGate: cleanMarker, draftGateMarker: cleanMarker, draftOpenActList: carriedList }],
    ["a carriedToHead that is not the current head", { ...base, currentHeadSha: merged, draftOpenActList: { ...carriedList, carriedToHead: "ef".repeat(20) } }],
  ]) {
    const refused = evaluatePrGateCoordination(input);
    assert.doesNotMatch(refused.agentRemedy?.command ?? "", /--converged-json/, name);
  }
  assert.match(result.agentRemedy.summary, /^Edit the PR body through scripts\/github\/edit-pr\.mjs, then post the body-only converged draft_gate verdict/);
  assert.match(result.reason, /every open act item of the current head is a PR-body item/);
  assert.doesNotMatch(result.reason, /fixer pass is not proven landed/);
  const blocked = evaluatePrGateCoordination({ ...base, draftOpenActList: { headSha: head, openActCount: 1, blockers: [{ kind: "round_cap_reached", reason: "new_act", item: "[high] x (new_act)" }], bodyOnly: true } });
  assert.equal(blocked.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  // The posted converged verdict is clean evidence at the head: the refusal no longer applies and the result is not address_review_feedback.
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const done = evaluatePrGateCoordination({ ...base, draftRoundRefused: false, draftGate: { ...clean, cleanEvidenceExists: true, currentHeadClean: true }, draftGateMarker: clean, draftOpenActList: null });
  assert.notEqual(done.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, done.reason);
  assert.notEqual(done.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, done.reason);
});

// GATE-EXEC-SOFT-CAP: a blocker (a high without a judgeFix at the cap round) that is no PR-body item keeps report_blocked, whether or not the round is refused.
test("a draft cap-round act list with a non-body-only blocker routes to report_blocked with the blocker in the reason", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict, draftRoundRefused: false };
  const result = evaluatePrGateCoordination({ ...base, draftOpenActList: { headSha: head, openActCount: 1, blockers: [{ kind: "round_cap_reached", item: "[high] x" }] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.equal(result.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  assert.match(result.reason, /names a human decision \(GATE-EXEC-SOFT-CAP, GATE-EXEC-CAP-BRAKES\): \[high\] x\./);
  assert.ok(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK));
});

// AC7: a failed growth read with a forecast stops the lane; an operator decision (operatorCleared) clears it, a missing forecast never stops it.
test("a failed growth read with a forecast routes report_blocked until an operator decision clears it", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const capBrakes = { gate: "draft_gate", round: 1, cap: 3, actCounts: [1], items: ["fp [medium] x"], forecastWloc: 120, growthReadError: "git fetch failed" };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict, draftOpenActList: { headSha: head, openActCount: 1, blockers: [] } };
  const stopped = evaluatePrGateCoordination({ ...base, capBrakes });
  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, stopped.reason);
  assert.equal(stopped.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  assert.match(stopped.reason, /growth_unread: .*\(git fetch failed\).*rerun.*--operator-focus-file/);
  assert.equal(evaluatePrGateCoordination({ ...base, capBrakes: { ...capBrakes, operatorCleared: true } }).nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  // A failed forecast read carries no forecastWloc and stops the same way, naming the read error.
  const unreadForecast = evaluatePrGateCoordination({ ...base, capBrakes: { ...capBrakes, forecastWloc: null, growthReadError: "the body of linked issue #9 could not be fetched" } });
  assert.equal(unreadForecast.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, unreadForecast.reason);
  assert.match(unreadForecast.reason, /growth_unread: the growth limit could not be read \(the body of linked issue #9 could not be fetched\)/);
});

// Issue 3691: a decided round past the cap followed by merges only carries its act list to the merged head; the poster wrote `blocked` at the round head, which the operator clear accepts.
test("3691: a carried operator-cleared act list with a blocked marker at the round head routes the fixer with the focus file, and only then", () => {
  const head = "ab".repeat(20), merged = "cd".repeat(20);
  const marker = (verdict) => ({ visible: true, headSha: head, verdict, contractComplete: true });
  const capBrakes = { gate: "draft_gate", round: 3, cap: 2, actCounts: [3, 3, 3], items: ["fp [medium] x"], operatorCleared: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: merged, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", draftGate: marker("blocked"), draftGateMarker: marker("blocked"), capBrakes };
  const list = { headSha: head, carriedToHead: merged, openActCount: 3, blockers: [], operatorCleared: true };
  const routed = evaluatePrGateCoordination({ ...base, draftOpenActList: list });
  assert.equal(routed.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, routed.reason);
  assert.match(routed.agentRemedy.command, /emit-fixer-work-order\.mjs .*--operator-focus-file/);
  const uncleared = evaluatePrGateCoordination({ ...base, draftOpenActList: { ...list, operatorCleared: undefined } });
  assert.notEqual(uncleared.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
});

test("3105 AC15: an eligible open act list wins over a BEHIND-only refresh, and a real conflict still resolves first", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict, draftOpenActList: { headSha: head, openActCount: 2, blockers: [] } };
  const behind = evaluatePrGateCoordination({ ...base, mergeStateStatus: "BEHIND", mergeable: "MERGEABLE" });
  assert.equal(behind.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, behind.reason);
  for (const merge of [{ mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" }, { mergeStateStatus: "BEHIND", mergeable: "CONFLICTING" }]) {
    const conflict = evaluatePrGateCoordination({ ...base, ...merge });
    assert.equal(conflict.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS, JSON.stringify(merge));
  }
  // Without an eligible act list, BEHIND keeps its refresh.
  const noList = evaluatePrGateCoordination({ ...base, draftOpenActList: undefined, mergeStateStatus: "BEHIND", mergeable: "MERGEABLE" });
  assert.equal(noList.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS, noList.reason);
});

test("a ready PR with clean pre_approval evidence but no clean draft evidence reconciles the draft gate", () => {
  const base = { pr: 9, repo: "o/r", currentHeadSha: "abc123456789", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, loopDisposition: DISPOSITION.CLEAN_CONVERGED, ciStatus: "success", sameHeadCleanConverged: true, draftGate: { visible: false }, preApprovalGate: gate({ visible: true, headSha: "abc123456789", verdict: "clean", currentHeadClean: true }) };
  const none = evaluatePrGateCoordination(base);
  assert.equal(none.gateBoundary, PR_CHECKPOINT.DRAFT_GATE_NEEDED);
  assert.equal(none.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
});

test("a ready PR without clean draft evidence routes to the draft gate and never to pre_approval_gate", () => {
  const result = evaluatePrGateCoordination({ pr: 9, repo: "o/r", currentHeadSha: "abc123456789", prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, loopDisposition: DISPOSITION.CLEAN_CONVERGED, ciStatus: "success", sameHeadCleanConverged: true, draftGate: { visible: false } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
  assert.equal(result.draftGateAlreadySatisfied, false);
  assert.deepEqual({ on: result.blockedOn, remedy: result.agentRemedy }, { on: undefined, remedy: undefined });
  assert.ok(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("unconfirmed-CI block carries the exact wait-pr-checks agentRemedy", () => {
  const result = evaluatePrGateCoordination({
    repo: "o/r",
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    loopDisposition: DISPOSITION.CLEAN_CONVERGED,
    sameHeadCleanConverged: true,
    ciStatus: "crediblyGreen",
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
    preApprovalGateMarker: gate({ visible: false }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.agentRemedy.command, "node <dev-loops-package-root>/scripts/github/wait-pr-checks.mjs --repo o/r --pr 266 --timeout 600");
});

test("a draft PR with a missing refinement artifact is blocked on the operator decision (#3105)", () => {
  const result = evaluatePrGateCoordination({
    pr: 7,
    repo: "o/r",
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    ciStatus: "success",
    refinementArtifact: { status: "missing" },
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(result.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
});

// Issue 3139 AC1: one clean draft-verdict predicate; the detector's cleanEvidenceExists and the ordering check agree on blank-headSha and invisible evidence.
for (const { name, evidence, clean } of [
  { name: "visible clean with a headSha", evidence: { visible: true, headSha: "abc1234", verdict: "clean" }, clean: true },
  { name: "clean with a blank headSha", evidence: { visible: true, headSha: "  ", verdict: "clean" }, clean: false },
  { name: "clean with visible false", evidence: { visible: false, headSha: "abc1234", verdict: "clean" }, clean: false },
  { name: "blocked verdict", evidence: { visible: true, headSha: "abc1234", verdict: "blocked" }, clean: false },
]) {
  test(`isCleanDraftVerdict agrees with draftGate.cleanEvidenceExists: ${name}`, () => {
    const result = evaluatePrGateCoordination({
      pr: 10,
      currentHeadSha: "abc123456789",
      prDraft: true,
      lifecycleState: STATE.PR_DRAFT,
      loopDisposition: DISPOSITION.ACTION_REQUIRED,
      draftGate: gate(evidence),
    });
    assert.equal(isCleanDraftVerdict(evidence), clean);
    assert.equal(result.draftGate.cleanEvidenceExists, clean);
  });
}

test("copilot_unavailable allows pre_approval_gate and notes Copilot was unavailable", () => {
  const input = {
    pr: 10,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.COPILOT_UNAVAILABLE,
    copilotRequestNotObservable: true,
    loopDisposition: DISPOSITION.DONE,
    copilotReviewRequestStatus: "none",
    unresolvedThreadCount: 0,
    ciStatus: "success",
    copilotReviewRoundCount: 0,
    maxCopilotRounds: 3,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
  };
  const result = evaluatePrGateCoordination(input);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.ok(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.match(result.reason, /request_not_observable/);
  assert.match(result.gateEvidenceNote, /Copilot was unavailable/);
  assert.equal(shouldGuardCopilotReviewRequest({
    copilotReviewRequestStatus: "none",
    copilotUnavailable: true,
    maxCopilotRounds: 3,
    gateBoundary: result.gateBoundary,
  }), false);
});

const unavailableInput = {
  pr: 10,
  currentHeadSha: "fedcba987654",
  prDraft: false,
  lifecycleState: STATE.COPILOT_UNAVAILABLE,
  copilotRequestNotObservable: true,
  loopDisposition: DISPOSITION.DONE,
  copilotReviewRequestStatus: "none",
  unresolvedThreadCount: 0,
  ciStatus: "success",
  copilotReviewRoundCount: 0,
  maxCopilotRounds: 3,
  draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
  draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
};

test("copilot_unavailable with unresolved threads does not open pre_approval_gate", () => {
  const result = evaluatePrGateCoordination({ ...unavailableInput, unresolvedThreadCount: 2 });
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
});

test("copilot_unavailable CI reasons name the unavailability, not the round cap", () => {
  for (const ciStatus of ["failure", "pending"]) {
    const result = evaluatePrGateCoordination({ ...unavailableInput, ciStatus });
    assert.match(result.reason, /request_not_observable/);
    assert.doesNotMatch(result.reason, /round[ _]cap/i);
  }
});

test("copilot_unavailable with failing CI blocks on the operator, and with credibly green CI names a runnable wait-pr-checks remedy", () => {
  const failing = evaluatePrGateCoordination({ ...unavailableInput, ciStatus: "failure" });
  assert.equal(failing.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(failing.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  const green = evaluatePrGateCoordination({ ...unavailableInput, repo: "owner/repo", ciStatus: "crediblyGreen" });
  assert.equal(green.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(green.agentRemedy.command, /wait-pr-checks\.mjs --repo owner\/repo --pr 10/);
});

test("the raw copilotRequestNotObservable flag never bypasses an observable Copilot request or review", () => {
  for (const [label, overrides] of [
    ["requested", { copilotReviewRequestStatus: "requested" }],
    ["already-requested", { copilotReviewRequestStatus: "already-requested" }],
  ]) {
    const result = evaluatePrGateCoordination({ ...unavailableInput, ...overrides });
    assert.ok(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE), label);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, label);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW, label);
  }
});

test("a clean draft with prior pre-approval acts routes to scoped verification before ready", () => {
  const headSha = "a".repeat(40);
  const input = {
    repo: "owner/repo",
    pr: 10,
    currentHeadSha: headSha,
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    ciStatus: "success",
    draftGate: gate({ visible: true, headSha, verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha, verdict: "clean", contractComplete: true }),
  };
  for (const unresolvedGateThreadCount of [2, 1]) {
    const result = evaluatePrGateCoordination({
      ...input,
      unresolvedThreadCount: unresolvedGateThreadCount,
      unresolvedGateThreadCount,
      hasPriorPreApprovalCodeActThreads: true,
    });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
    assert.equal(result.blockedOn, undefined);
    assert.match(result.agentRemedy.command, /gate verify-pre-approval-acts/);
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  }
  const closed = evaluatePrGateCoordination({ ...input, unresolvedThreadCount: 0, unresolvedGateThreadCount: 0 });
  assert.equal(closed.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  const ready = evaluatePrGateCoordination({ ...unavailableInput, ...input, prDraft: false,
    lifecycleState: STATE.COPILOT_UNAVAILABLE, unresolvedThreadCount: 0, unresolvedGateThreadCount: 0 });
  assert.equal(ready.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
});

test("#3373: the reply_resolve_review_threads reason names the routed clean-post close for a judge-act pr_body thread, on the clean-marker branch", () => {
  const base = {
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    unresolvedGateThreadCount: 1,
  };
  const cleanMarker = evaluatePrGateCoordination({
    ...base,
    draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
  });
  for (const result of [cleanMarker]) {
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
    assert.match(result.reason, /resolved by the close that the same-head clean gate verdict repost runs/);
    assert.match(result.reason, /disposed it act with a pr_body remedy after the PR-body edit is applied/);
    assert.match(result.reason, /closed by the close of the next clean gate verdict post after a new PR commit, and until then it goes to the fixer in a threads order/);
    assert.match(result.reason, /judge-disposed act with an evidence-only remedy, or with a pr_body remedy once the PR-body edit is applied — closed by that same close/);
    assert.doesNotMatch(result.reason, /close-gate-findings/);
  }
});

// ADR 0324 (AC3): a draft PR goes ready only on clean current-head draft_gate evidence; a findings cap round with a landed fix is never a ready route.
test("a draft PR whose cap round has findings and a landed fix routes to the scoped round, never to ready (ADR 0324)", () => {
  const result = evaluatePrGateCoordination({
    pr: 10,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "success",
    unresolvedGateThreadCount: 0,
    draftGate: gate({ visible: true, headSha: "def5678", verdict: "findings_present" }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, result.reason);
  assert.ok(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

// Issue 3414 ac:1: a draft round fans out only on settled green current-head CI.
for (const [ciStatus, nextAction] of [["pending", PR_CHECKPOINT_ACTION.WAIT_FOR_CI], ["failure", PR_CHECKPOINT_ACTION.REPORT_BLOCKED], ["success", PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE]]) {
  test(`draft PR with ${ciStatus} current-head CI routes to ${nextAction} (issue 3414 ac:1)`, () => {
    const result = evaluatePrGateCoordination({
      repo: "owner/repo",
      pr: 3414,
      currentHeadSha: "abc123456789",
      prDraft: true,
      lifecycleState: STATE.PR_DRAFT,
      loopDisposition: DISPOSITION.ACTION_REQUIRED,
      ciStatus,
      draftGate: gate({ visible: false }),
      draftGateMarker: gate({ visible: false }),
    });
    assert.equal(result.nextAction, nextAction);
    assert.equal(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE), ciStatus === "success");
    if (ciStatus === "failure") {
      assert.match(result.agentRemedy.command, /wait-pr-checks\.mjs --repo owner\/repo --pr 3414/);
      assert.match(result.agentRemedy.summary, /--ci-file/);
      // The recovery names the CI-fix route, not only the read-only wait command (RECOVERY-COMMAND-REQUIRED).
      assert.match(result.recovery, /^route fix_ci_failure: /);
      assert.ok(result.recovery.includes(result.agentRemedy.command));
      assert.match(result.recovery, /node <dev-loops-package-root>\/scripts\/loop\/emit-fixer-work-order\.mjs --repo owner\/repo --pr 3414 --head-sha abc123456789 --phase full --harness <claude\|pi\|codex> --ci-file <that file>/);
      assert.ok(result.agentRemedy.summary.includes("--repo owner/repo --pr 3414 --head-sha abc123456789"));
      assert.match(result.agentRemedy.summary, /--gate <the round's gate>/);
      assert.match(result.agentRemedy.summary, /apply each `prBodyItems` entry the emitter prints with scripts\/github\/edit-pr\.mjs \(GATE-EXEC-THREAD-DISPOSITION\)/);
      assert.doesNotMatch(result.agentRemedy.summary, /--gate draft_gate/);
    }
  });
}

test("draft PR with red CI and no repo names the operator and no recovery (issue 3414 guard)", () => {
  const result = evaluatePrGateCoordination({
    pr: 3414,
    currentHeadSha: "abc123456789",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    ciStatus: "failure",
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
  });
  assert.equal(result.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
  assert.equal(result.recovery, undefined);
});

// GATE-EXEC-CAP-BRAKES: a cap brake stop is a report_blocked with blockedOn operator_decision, the numbers and the named items.
test("cap brakes: a pre_approval_gate round posted past the ceiling stops with round_cap_reached and the named items, while the scoped rounds themselves run", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "blocked", contractComplete: true };
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", maxCopilotRounds: 0, draftGate: clean, draftGateMarker: clean, preApprovalGate: verdict, preApprovalGateMarker: verdict };
  const stop = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "pre_approval_gate", round: 5, cap: 2, items: ["[medium] guard is missing (new_act)"] } });
  assert.deepEqual({ next: stop.nextAction, on: stop.blockedOn }, { next: PR_CHECKPOINT_ACTION.REPORT_BLOCKED, on: BLOCKED_ON.OPERATOR_DECISION });
  assert.match(stop.reason, /round_cap_reached.*round 5 is past the round ceiling of 4/);
  assert.match(stop.reason, /\[medium\] guard is missing/);
  // The scoped rounds (cap+1 and cap+2) are not stopped by the cap.
  for (const round of [3, 4]) {
    const scoped = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "pre_approval_gate", round, cap: 2, items: [] } });
    assert.doesNotMatch(scoped.reason, /round_cap_reached/);
    assert.equal(scoped.nextAction, "run_pre_approval_gate", scoped.reason);
  }
});

// GATE-COMMENT-BLOCKED-BY: a pre_approval_gate verdict blocked only by unticked rows reruns the gate up to the round ceiling (cap+2), then stops.
test("a ready PR whose pre_approval_gate verdict is blocked only by unticked_checkboxes runs the gate at the round ceiling and stops past it with a recovery", () => {
  const head = "ab".repeat(20);
  const blocked = { visible: true, headSha: head, verdict: "blocked", blockedBy: ["unticked_checkboxes"], contractComplete: true };
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", maxCopilotRounds: 0, draftGate: clean, draftGateMarker: clean, preApprovalGate: blocked, preApprovalGateMarker: blocked };
  const atCeiling = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "pre_approval_gate", round: 4, cap: 2, items: [] } });
  assert.equal(atCeiling.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, atCeiling.reason);
  const past = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "pre_approval_gate", round: 5, cap: 2, items: [] } });
  assert.equal(past.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(past.reason, /round_cap_reached/);
  assert.ok(past.recovery, "the stop carries a recovery");
});

// Issue 3604: a posted round whose open act items are all PR-body items, with the PR body edited since, returns the gate round on a draft and a ready PR, below and past the cap.
test("body-only retirement (issue 3604): the gate round runs on a ready PR and on a draft PR past the cap, while a draft PR below the cap keeps the converged post", () => {
  const head = "ab".repeat(20);
  const posted = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const draft = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: posted, draftGateMarker: posted, draftOpenActList: { headSha: head, openActCount: 1, blockers: [], bodyOnly: true } };
  const ready = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", maxCopilotRounds: 0, draftGate: clean, draftGateMarker: clean, preApprovalGate: posted, preApprovalGateMarker: posted };
  assert.equal(evaluatePrGateCoordination({ ...draft }).nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  for (const [cap, round] of [[4, 2], [2, 4]]) {
    const draftResult = evaluatePrGateCoordination({ ...draft, bodyOnlyRetire: true, draftRoundRefused: round > cap, capBrakes: { gate: "draft_gate", round, cap, items: [] } });
    // Below the cap the ADR 0332 body-only converged post stays the route; only a cap-refused draft round reruns.
    assert.equal(draftResult.nextAction, round > cap ? PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE : PR_CHECKPOINT_ACTION.REPORT_BLOCKED, draftResult.reason);
    const readyResult = evaluatePrGateCoordination({ ...ready, bodyOnlyRetire: true, capBrakes: { gate: "pre_approval_gate", round, cap, items: [] } });
    assert.equal(readyResult.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, readyResult.reason);
  }
  // A closed act list (the PR-body act close resolved its threads) still reruns: the clean post would read the stale ledger.
  const closed = { ...ready, draftOpenActList: { headSha: head, openActCount: 0, deferredAll: true, blockers: [] }, capBrakes: { gate: "pre_approval_gate", round: 2, cap: 4, items: [] } };
  const rerun = evaluatePrGateCoordination({ ...closed, bodyOnlyRetire: true });
  assert.equal(rerun.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, rerun.reason);
  const noBrakes = evaluatePrGateCoordination({ ...closed, bodyOnlyRetire: true, capBrakes: null });
  assert.equal(noBrakes.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, noBrakes.reason);
  const unedited = evaluatePrGateCoordination({ ...closed });
  assert.equal(unedited.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, unedited.reason);
  assert.match(unedited.agentRemedy.command, /gate upsert-verdict .*--verdict clean/);
});

// Issue 3464 AC2, AC5, AC7: the draft cap and the growth brake, both gates, through the one policy.
test("cap brakes: a draft_gate round posted past the ceiling stops with round_cap_reached, while the scoped rounds cap+1 and cap+2 route to the fixer (cap 2)", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict, draftOpenActList: { headSha: head, openActCount: 1, blockers: [] } };
  const items = ["[medium] guard is missing (new_act)"];
  const stop = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "draft_gate", round: 5, cap: 2, actCounts: [3, 2, 1], items } });
  assert.deepEqual({ next: stop.nextAction, on: stop.blockedOn }, { next: PR_CHECKPOINT_ACTION.REPORT_BLOCKED, on: BLOCKED_ON.OPERATOR_DECISION });
  assert.match(stop.reason, /round_cap_reached.*round 5 is past the round ceiling of 4.*draft_gate/);
  for (const round of [3, 4]) {
    const scoped = evaluatePrGateCoordination({ ...base, capBrakes: { gate: "draft_gate", round, cap: 2, actCounts: [3, 2], items } });
    assert.doesNotMatch(scoped.reason, /round_cap_reached/);
    assert.equal(scoped.nextAction, "address_review_feedback", scoped.reason);
  }
  // DoD row 2: a clean scoped final round is the draft exit.
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const cleanScoped = evaluatePrGateCoordination({ ...base, draftGate: clean, draftGateMarker: clean, draftOpenActList: undefined, capBrakes: { gate: "draft_gate", round: 3, cap: 2, actCounts: [3, 0], items: [] } });
  assert.equal(cleanScoped.nextAction, "mark_ready_for_review", cleanScoped.reason);
});

test("cap brakes: growth stops both gates above twice the forecast, with both numbers; at the threshold and with the largest of several forecasts it runs; a cleared stop recurs (AC5, AC7)", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const shapes = {
    draft_gate: { prDraft: true, lifecycleState: STATE.PR_DRAFT, draftGate: verdict, draftGateMarker: verdict, draftOpenActList: { headSha: head, openActCount: 1, blockers: [] } },
    pre_approval_gate: { prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK, maxCopilotRounds: 0, draftGate: clean, draftGateMarker: clean, preApprovalGate: verdict, preApprovalGateMarker: verdict },
  };
  for (const [gate, shape] of Object.entries(shapes)) {
    const base = { pr: 9, repo: "o/r", currentHeadSha: head, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", ...shape };
    const brakes = (wholeLogicLoc, forecastWloc) => ({ gate, round: 1, cap: 2, actCounts: [1], items: ["[medium] guard is missing (new_act)"], wholeLogicLoc, forecastWloc });
    const above = evaluatePrGateCoordination({ ...base, capBrakes: brakes(761, 380) });
    assert.deepEqual({ next: above.nextAction, on: above.blockedOn, remedy: above.agentRemedy }, { next: PR_CHECKPOINT_ACTION.REPORT_BLOCKED, on: BLOCKED_ON.OPERATOR_DECISION, remedy: undefined }, gate);
    assert.match(above.reason, /growth_past_forecast.*wholeLogicLoc 761 is above 2 times the forecast wloc 380/, gate);
    assert.match(above.reason, /operator focus item whose decision names the act items by fingerprint/, gate);
    assert.match(above.reason, /forecast line under `## Size forecast` of the linked issue/, `${gate} names the forecast edit exit`);
    // A clear at head A does not carry to the next judged head, which stops again while it stays above twice the forecast (AC7).
    assert.doesNotMatch(evaluatePrGateCoordination({ ...base, capBrakes: { ...brakes(761, 380), operatorCleared: true } }).reason, /growth_past_forecast/, `${gate} cleared at head A`);
    const next = evaluatePrGateCoordination({ ...base, capBrakes: brakes(900, 380) });
    assert.equal(next.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, gate);
    assert.match(next.reason, /growth_past_forecast/, `${gate} next judged head`);
    assert.doesNotMatch(evaluatePrGateCoordination({ ...base, capBrakes: brakes(760, 380) }).reason, /growth_past_forecast/, `${gate} at the threshold`);
    // The largest of several forecast lines is the forecast the caller passes (forecastWlocs, max), so 761 is below twice 400.
    assert.doesNotMatch(evaluatePrGateCoordination({ ...base, capBrakes: brakes(761, Math.max(120, 400, 380)) }).reason, /growth_past_forecast/, `${gate} several forecasts`);
    assert.doesNotMatch(evaluatePrGateCoordination({ ...base, capBrakes: brakes(5000, null) }).reason, /growth_past_forecast/, `${gate} no forecast never stops`);
  }
});

// Issue 3589: an operator decision on every act item clears a cap brake stop where it is reported.
test("cap brakes: operatorCleared routes past each operator stop; without it the stop names the items and --operator-focus-file", () => {
  const head = "ab".repeat(20);
  const clean = { visible: true, headSha: head, verdict: "clean", contractComplete: true };
  const verdict = { visible: true, headSha: head, verdict: "blocked", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: false, lifecycleState: STATE.PR_READY_NO_FEEDBACK, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", maxCopilotRounds: 0, draftGate: clean, draftGateMarker: clean, preApprovalGate: verdict, preApprovalGateMarker: verdict };
  // Body-only act items (pr_body remedies) sit next to a code item, as the dod:0 fixture names them.
  const items = ["abcdef0123456789 [medium] body wording (new_act)", "0123456789abcdef [low] PR description validation evidence (pr_body)"];
  const cases = {
    growth_past_forecast: { gate: "pre_approval_gate", round: 3, cap: 2, wholeLogicLoc: 810, forecastWloc: 380, items },
    round_cap_reached: { gate: "pre_approval_gate", round: 5, cap: 2, items },
  };
  for (const [reason, brakes] of Object.entries(cases)) {
    const stopped = evaluatePrGateCoordination({ ...base, capBrakes: brakes });
    assert.deepEqual({ next: stopped.nextAction, on: stopped.blockedOn }, { next: PR_CHECKPOINT_ACTION.REPORT_BLOCKED, on: BLOCKED_ON.OPERATOR_DECISION }, reason);
    assert.match(stopped.reason, new RegExp(reason));
    for (const item of items) assert.ok(stopped.reason.includes(item), reason);
    assert.match(stopped.reason, /--operator-focus-file <path> to loop gate-coordination, write-gate-context\.mjs, upsert-checkpoint-verdict\.mjs and emit-fixer-work-order\.mjs/, reason);
    const cleared = evaluatePrGateCoordination({ ...base, capBrakes: { ...brakes, operatorCleared: true } });
    assert.equal(cleared.nextAction, evaluatePrGateCoordination(base).nextAction, `${reason}: a cleared stop routes as if no brake applied`);
    assert.notEqual(cleared.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, `${reason}: ${cleared.reason}`);
  }
});

// A fix pass moved the head past a gate round whose judge-act threads are all that is open: the round itself is next, not the fixer.
const staleRoundInput = (extra = {}) => ({
  pr: 266,
  currentHeadSha: "abc123456789",
  prDraft: false,
  lifecycleState: STATE.UNRESOLVED_FEEDBACK_PRESENT,
  loopDisposition: DISPOSITION.UNRESOLVED_FEEDBACK,
  draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
  draftGateMarker: gate({ visible: false }),
  preApprovalGate: gate({ visible: false }),
  preApprovalGateMarker: gate({ visible: false }),
  copilotReviewOnCurrentHead: true,
  ...extra,
});

test("ready PR whose only open threads are judge-act threads from an older ancestor head runs the pre_approval_gate", () => {
  const result = evaluatePrGateCoordination(staleRoundInput({ staleGateRoundThreadsOnly: true }));
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert(!result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK));
});

test("operatorClosedGateThreadsOnly admits the pre_approval_gate on a ready PR whose open threads all belong to operator-closed findings, and an absent or false flag refuses", () => {
  const admitted = evaluatePrGateCoordination(staleRoundInput({ operatorClosedGateThreadsOnly: true }));
  assert.equal(admitted.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  assert.match(admitted.reason, /operator focus file defers or rejects/);
  assert(!admitted.allowedNextActions.includes(PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK));
  for (const extra of [{}, { operatorClosedGateThreadsOnly: false }]) {
    const refused = evaluatePrGateCoordination(staleRoundInput(extra));
    assert.equal(refused.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
    assert(!refused.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  }
});

test("operatorClosedGateThreadsOnly admits the pre_approval_gate in already_fixed_needs_reply_resolve, and an absent flag still routes to reply/resolve", () => {
  const state = { lifecycleState: STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE };
  const admitted = evaluatePrGateCoordination(staleRoundInput({ ...state, operatorClosedGateThreadsOnly: true, ciStatus: "success", sameHeadCleanConverged: true }));
  assert.equal(admitted.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, admitted.reason);
  assert.match(admitted.reason, /operator focus file defers or rejects/);
  assert.equal(evaluatePrGateCoordination(staleRoundInput(state)).nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
});

test("operatorClosedGateThreadsOnly in already_fixed_needs_reply_resolve keeps the CI hold and the Copilot re-request check", () => {
  const input = { lifecycleState: STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE, operatorClosedGateThreadsOnly: true, ciStatus: "success", sameHeadCleanConverged: true };
  assert.equal(evaluatePrGateCoordination(staleRoundInput({ ...input, ciStatus: "failure" })).nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(evaluatePrGateCoordination(staleRoundInput({ ...input, ciStatus: "pending" })).nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI);
  assert.equal(evaluatePrGateCoordination(staleRoundInput({ ...input, sameHeadCleanConverged: false, copilotReviewOnCurrentHead: false })).nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
});

test("3651: a ready PR whose every open pre_approval_gate act item is declined names the clean-verdict poster; open threads or no list do not", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: { visible: true, headSha: head, verdict: "clean", contractComplete: true }, preApprovalGate: verdict, preApprovalGateMarker: verdict, draftOpenActList: { headSha: head, openActCount: 0, deferredAll: true, blockers: [] } };
  const declined = evaluatePrGateCoordination(base);
  assert.equal(declined.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, declined.reason);
  assert.match(declined.agentRemedy.command, /gate upsert-verdict .*--gate pre_approval_gate --verdict clean /);
  assert.doesNotMatch(declined.agentRemedy.command, /--operator-focus-file/);
  assert.notEqual(evaluatePrGateCoordination({ ...base, unresolvedUndeferredGateThreadCount: 1 }).nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.notEqual(evaluatePrGateCoordination({ ...base, draftOpenActList: null }).nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  const invalidated = evaluatePrGateCoordination({ ...base, sameHeadCleanConverged: true, gateFullInvalidated: ["pre_approval_gate"] });
  assert.equal(invalidated.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, invalidated.reason);
  assert(!invalidated.agentRemedy?.command?.includes("upsert-verdict"), invalidated.agentRemedy?.command);
  // The operator-closed gate threads stay open until a clean post, which gate:full withholds: the full round still runs.
  const openThread = { ...base, gateFullInvalidated: ["pre_approval_gate"], unresolvedThreadCount: 1, unresolvedGateThreadCount: 1, unresolvedUndeferredGateThreadCount: 0 };
  const atCap = { copilotReviewRoundCount: 2, maxCopilotRounds: 2, copilotConvergenceOk: true };
  for (const lifecycleState of [STATE.UNRESOLVED_FEEDBACK_PRESENT, STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE, STATE.ROUND_CAP_REACHED]) {
    const input = { ...openThread, lifecycleState, sameHeadCleanConverged: true, ...(lifecycleState === STATE.ROUND_CAP_REACHED ? atCap : {}) };
    const open = evaluatePrGateCoordination(input);
    assert.equal(open.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, open.reason);
    for (const extra of [{ unresolvedUndeferredGateThreadCount: 1 }, { unresolvedThreadCount: 2 }]) {
      const refused = evaluatePrGateCoordination({ ...input, ...extra });
      assert.notEqual(refused.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, refused.reason);
      if (lifecycleState === STATE.ROUND_CAP_REACHED) assert.equal(refused.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, refused.reason);
    }
  }
});

test("security floor on pre_approval_gate: a posted blocked verdict with a security-floor blocker never routes to the fixer or a new gate round", () => {
  const head = "ab".repeat(20);
  const blocked = { visible: true, headSha: head, verdict: "blocked", contractComplete: true };
  const floor = { kind: "round_cap_reached", reason: "new_act", item: "[high] forged approval (new_act)" };
  const result = evaluatePrGateCoordination({ pr: 9, repo: "o/r", currentHeadSha: head, prDraft: false, lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: { visible: true, headSha: head, verdict: "clean", contractComplete: true }, preApprovalGate: blocked, preApprovalGateMarker: blocked, draftOpenActList: { headSha: head, openActCount: 1, blockers: [floor] } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.equal(result.blockedOn, BLOCKED_ON.OPERATOR_DECISION);
});

test("3652: a draft PR whose every open act item is deferred names the clean-verdict poster; a clean marker offers mark_ready; open items still route the fixer", () => {
  const head = "ab".repeat(20);
  const verdict = { visible: true, headSha: head, verdict: "findings_present", contractComplete: true };
  const base = { pr: 9, repo: "o/r", currentHeadSha: head, prDraft: true, lifecycleState: STATE.PR_DRAFT, loopDisposition: DISPOSITION.ACTION_REQUIRED, ciStatus: "success", draftGate: verdict, draftGateMarker: verdict };
  const deferredList = { headSha: head, openActCount: 0, deferredAll: true, operatorClosed: true, blockers: [] };
  // 3651: a list the coordinator declined needs no operator focus file.
  const declined = evaluatePrGateCoordination({ ...base, draftOpenActList: { ...deferredList, operatorClosed: undefined } });
  assert.match(declined.agentRemedy.command, /gate upsert-verdict .*--verdict clean /);
  assert.doesNotMatch(declined.agentRemedy.command, /--operator-focus-file/);
  const invalidated = evaluatePrGateCoordination({ ...base, draftOpenActList: { ...deferredList, operatorClosed: undefined }, gateFullInvalidated: ["draft_gate"] });
  assert.equal(invalidated.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, invalidated.reason);
  assert(!invalidated.agentRemedy?.command?.includes("upsert-verdict"), invalidated.agentRemedy?.command);
  const deferred = evaluatePrGateCoordination({ ...base, draftOpenActList: deferredList });
  assert.equal(deferred.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, deferred.reason);
  assert(!deferred.allowedNextActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
  assert(deferred.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
  assert.match(deferred.agentRemedy.command, /gate upsert-verdict .*--verdict clean .*--operator-focus-file/);
  // The deferred item's own open gate thread (count 1, none left once it is excluded) still names the post.
  const ownThread = evaluatePrGateCoordination({ ...base, unresolvedGateThreadCount: 1, unresolvedUndeferredGateThreadCount: 0, draftOpenActList: deferredList });
  assert.equal(ownThread.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, ownThread.reason);
  assert.match(ownThread.agentRemedy.command, /gate upsert-verdict .*--verdict clean .*--operator-focus-file/);
  // A gate thread of a non-deferred finding withholds the post.
  const otherThread = evaluatePrGateCoordination({ ...base, unresolvedGateThreadCount: 2, unresolvedUndeferredGateThreadCount: 1, draftOpenActList: deferredList });
  assert(!otherThread.agentRemedy?.command?.includes("--operator-focus-file"), otherThread.reason);
  assert.notEqual(otherThread.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  // An unreadable thread count (-1) withholds the post.
  const unreadable = evaluatePrGateCoordination({ ...base, unresolvedGateThreadCount: -1, unresolvedUndeferredGateThreadCount: -1, draftOpenActList: deferredList });
  assert(!unreadable.agentRemedy?.command?.includes("--operator-focus-file"), unreadable.reason);
  // The scoped-round post writes a blocked verdict, which names the post too.
  const blockedVerdict = { ...verdict, verdict: "blocked" };
  const blocked = evaluatePrGateCoordination({ ...base, draftGate: blockedVerdict, draftGateMarker: blockedVerdict, draftOpenActList: deferredList });
  assert.equal(blocked.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, blocked.reason);
  assert.match(blocked.agentRemedy.command, /gate upsert-verdict .*--verdict clean .*--operator-focus-file/);
  const cleanVerdict = { ...verdict, verdict: "clean" };
  const clean = evaluatePrGateCoordination({ ...base, draftGate: cleanVerdict, draftGateMarker: cleanVerdict, draftOpenActList: deferredList });
  assert.equal(clean.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW, clean.reason);
  // Second AC1 hop: the clean post resolved the deferred item's gate thread, so the next run counts 0 and flips the PR ready.
  const afterPost = evaluatePrGateCoordination({ ...base, draftGate: cleanVerdict, draftGateMarker: cleanVerdict, unresolvedGateThreadCount: 0, unresolvedUndeferredGateThreadCount: 0, draftOpenActList: deferredList });
  assert.equal(afterPost.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW, afterPost.reason);
  // Until that thread is resolved, the open gate thread withholds the flip.
  const threadOpen = evaluatePrGateCoordination({ ...base, draftGate: cleanVerdict, draftGateMarker: cleanVerdict, unresolvedGateThreadCount: 1, unresolvedUndeferredGateThreadCount: 0, draftOpenActList: deferredList });
  assert.notEqual(threadOpen.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW, threadOpen.reason);
  const open = evaluatePrGateCoordination({ ...base, draftOpenActList: { headSha: head, openActCount: 1, blockers: [] } });
  assert.equal(open.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, open.reason);
});

test("ready PR with a Copilot, human or same-head thread among the open threads still routes to the fixer", () => {
  const result = evaluatePrGateCoordination(staleRoundInput({ staleGateRoundThreadsOnly: false }));
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
});

test("issue 3473: the re-request window result carries the refinement artifact", () => {
  const refinementArtifact = { status: "present", linkedIssue: 3473 };
  const result = evaluatePrGateCoordination({
    pr: 266,
    currentHeadSha: "fedcba987654",
    prDraft: false,
    lifecycleState: STATE.READY_TO_REREQUEST_REVIEW,
    sameHeadCleanConverged: true,
    ciStatus: "success",
    refinementArtifact,
    draftGate: gate({ visible: true, headSha: "fedcba9", verdict: "clean" }),
    draftGateMarker: gate({ visible: true, headSha: "fedcba9", verdict: "clean", contractComplete: true }),
    preApprovalGate: gate({ visible: false }),
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW);
  assert.deepEqual(result.refinementArtifact, refinementArtifact);
});

test("issue 3473: an incomplete-matrix reason without a linked issue number never reads #null", () => {
  const result = evaluatePrGateCoordination({
    pr: 902,
    currentHeadSha: "abc1234567",
    prDraft: true,
    lifecycleState: STATE.PR_DRAFT,
    loopDisposition: DISPOSITION.ACTION_REQUIRED,
    draftGate: gate({ visible: false }),
    draftGateMarker: gate({ visible: false }),
    refinementArtifact: {
      status: "missing",
      linkedIssue: null,
      specSource: "linked_issue",
      finding: "missing_explicit_non_goals",
    },
  });
  assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
  assert.match(result.reason, /incomplete refinement matrix/);
  assert.doesNotMatch(result.reason, /#null/);
});

test("issue 3473: internal_only waits for pending or missing required CI before final approval", () => {
  for (const ciStatus of ["pending", "none"]) {
    const result = evaluatePrGateCoordination({
      pr: 298,
      currentHeadSha: "abc123456789",
      prDraft: false,
      lifecycleState: STATE.PR_READY_NO_FEEDBACK,
      reviewMode: "internal_only",
      ciStatus,
      draftGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
      draftGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
      preApprovalGate: gate({ visible: true, headSha: "abc1234", verdict: "clean" }),
      preApprovalGateMarker: gate({ visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true }),
    });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI, ciStatus);
    assert.notEqual(result.gateBoundary, PR_CHECKPOINT.FINAL_APPROVAL_READY, ciStatus);
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW), ciStatus);
  }
});
