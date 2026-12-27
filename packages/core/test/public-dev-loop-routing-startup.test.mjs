import {
  assert,
  buildCleanPreApprovalGateEvidence,
  buildVisibleAsyncRun,
  DEV_LOOP_ACTOR,
  DEV_LOOP_ARTIFACT_STATE,
  DEV_LOOP_AUTHORIZATION,
  DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION,
  DEV_LOOP_EXECUTION_MODE,
  DEV_LOOP_GATE,
  DEV_LOOP_ISSUE_ASSIGNMENT_SEAM,
  DEV_LOOP_ISSUE_ASSIGNMENT_STATE,
  DEV_LOOP_ISSUE_LINKAGE_RESOLUTION,
  DEV_LOOP_ISSUE_READINESS,
  DEV_LOOP_PUBLIC_INTENT,
  DEV_LOOP_ROUTE_KIND,
  DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND,
  DEV_LOOP_STATUS,
  DEV_LOOP_TARGET_KIND,
  DEV_LOOP_TARGET_PREFERENCE,
  DEV_LOOP_VARIATION_PARAMETER_CONTRACT,
  DEV_LOOP_WAIT_SEMANTICS,
  evaluatePublicDevLoopRouting,
  EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY,
  INTERNAL_DEV_LOOP_STRATEGY,
  PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY,
  PUBLIC_DEV_LOOP_ENTRYPOINT,
  PUBLIC_DEV_LOOP_GATE_CONTRACT,
  publicContractUrl,
  readFile,
  resolveAuthoritativeStartupResumeBundle,
  RETROSPECTIVE_CHECKPOINT_STATE,
  test,
} from "./public-dev-loop-routing-test-helpers.mjs";

test("authoritative startup/resume bundle resolves routed state with authoritative minimum fields", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 89, linkedPr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "unresolved_feedback_present",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.PR);
  assert.equal(bundle.activeArtifact.issue, 89);
  assert.equal(bundle.activeArtifact.pr, 92);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.ROUTE);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP);
  assert.equal(
    bundle.issueLinkageResolution,
    DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
  );
});

test("the plain-review intent routes only a matching PR target to the read-only review strategy", () => {
  const prState = {
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
    ownership: DEV_LOOP_ACTOR.COPILOT,
    nextActor: DEV_LOOP_ACTOR.USER,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
  };

  const routed = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
    currentState: prState,
  });
  assert.equal(routed.selectedGate, DEV_LOOP_GATE.REVIEW);
  assert.equal(routed.routeKind, DEV_LOOP_ROUTE_KIND.ROUTE);
  assert.equal(routed.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.REVIEW);

  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    currentState: prState,
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    loopState: "pr_review_start",
  });
  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.selectedGate, DEV_LOOP_GATE.REVIEW);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.REVIEW);

  const missingPrTarget = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
    currentState: prState,
  });
  assert.equal(missingPrTarget.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(missingPrTarget.reason, /requires a PR target/);

  const unchangedPlainContinue = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.CONTINUE_ON_PR,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
    currentState: prState,
    targetPreference: DEV_LOOP_TARGET_PREFERENCE.PREFER_GITHUB_FIRST,
  });
  assert.equal(unchangedPlainContinue.selectedGate, DEV_LOOP_GATE.COPILOT_PR_FOLLOWUP);
  assert.equal(unchangedPlainContinue.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP);
});

test("the ui-review intent routes a PR target to the ui_review strategy", () => {
  const prState = {
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
    ownership: DEV_LOOP_ACTOR.COPILOT,
    nextActor: DEV_LOOP_ACTOR.USER,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
  };

  const routed = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
    currentState: prState,
  });
  assert.equal(routed.selectedGate, DEV_LOOP_GATE.UI_REVIEW);
  assert.equal(routed.routeKind, DEV_LOOP_ROUTE_KIND.ROUTE);
  assert.equal(routed.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.UI_REVIEW);

  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    currentState: prState,
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    loopState: "pr_ui_review_start",
  });
  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.selectedGate, DEV_LOOP_GATE.UI_REVIEW);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.UI_REVIEW);
  assert.equal(bundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.PR);
  assert.equal(bundle.activeArtifact.pr, 1234);
});

test("refine_issue_ux routes an issue state to ux_refine and fails closed on a PR target or state", () => {
  const issueState = {
    target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
    ownership: DEV_LOOP_ACTOR.LOCAL,
    nextActor: DEV_LOOP_ACTOR.LOCAL,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
  };
  const routed = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REFINE_ISSUE_UX,
    target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
    currentState: issueState,
  });
  assert.equal(routed.selectedGate, DEV_LOOP_GATE.UX_REFINE);
  assert.equal(routed.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.UX_REFINE);

  const prTarget = evaluatePublicDevLoopRouting({ intent: DEV_LOOP_PUBLIC_INTENT.REFINE_ISSUE_UX, target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 }, currentState: issueState });
  assert.equal(prTarget.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(prTarget.reason, /requires an issue target/);

  const otherIssue = evaluatePublicDevLoopRouting({ intent: DEV_LOOP_PUBLIC_INTENT.REFINE_ISSUE_UX, target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 87 }, currentState: issueState });
  assert.equal(otherIssue.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(otherIssue.reason, /requires a valid canonical state for the same issue/);

  const linkedPr = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REFINE_ISSUE_UX,
    target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
    currentState: { ...issueState, target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86, linkedPr: 88 }, ownership: DEV_LOOP_ACTOR.COPILOT },
  });
  assert.equal(linkedPr.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(linkedPr.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);

  // A bundle that asks for UX refinement on a PR canonical state selects no write-capable strategy.
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.REFINE_ISSUE_UX,
    currentState: { ...issueState, target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 } },
    artifactState: "open",
    loopState: "pr_followup_start",
  });
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
});

test("review_pr_ui without a PR target fails closed", () => {
  const result = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  assert.equal(result.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(result.reason, /requires a PR target/);
});

test("review_pr_ui with a non-PR canonical state fails closed", () => {
  const result = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 },
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  assert.equal(result.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(result.reason, /requires a valid canonical PR state/);
});

test("review_pr_ui with a conflicting canonical PR state fails closed", () => {
  const result = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 },
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 99 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  assert.equal(result.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(result.reason, /target conflicts/);
});

test("review_pr without a canonical state fails closed", () => {
  const result = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 },
  });

  assert.equal(result.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(result.reason, /requires a valid canonical PR state/);
});

test("review_pr with a non-PR canonical state fails closed", () => {
  const result = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 },
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  assert.equal(result.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(result.reason, /requires a valid canonical PR state/);
});

test("review_pr with a conflicting canonical PR state fails closed", () => {
  const result = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 88 },
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 99 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  assert.equal(result.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(result.reason, /target conflicts/);
});

test("review_pr never preempts the authoritative lifecycle gates (the plain-review intercept stays after them)", () => {
  const pr = 88;
  const baseState = {
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr },
    ownership: DEV_LOOP_ACTOR.COPILOT,
    nextActor: DEV_LOOP_ACTOR.USER,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
  };
  const cases = [
    {
      name: "status DONE routes to the done/terminal stop",
      state: { ...baseState, status: DEV_LOOP_STATUS.DONE },
      gate: DEV_LOOP_GATE.STOP_DONE_TERMINAL,
    },
    {
      name: "status BLOCKED routes to the blocked stop",
      state: { ...baseState, status: DEV_LOOP_STATUS.BLOCKED },
      gate: DEV_LOOP_GATE.STOP_BLOCKED_OR_NOT_AUTHORIZED,
    },
    {
      name: "authorization NOT_AUTHORIZED routes to the blocked/not-authorized stop",
      state: { ...baseState, authorization: DEV_LOOP_AUTHORIZATION.NOT_AUTHORIZED },
      gate: DEV_LOOP_GATE.STOP_BLOCKED_OR_NOT_AUTHORIZED,
    },
    {
      name: "status WAITING routes to the wait/watch gate",
      state: { ...baseState, status: DEV_LOOP_STATUS.WAITING },
      gate: DEV_LOOP_GATE.WAIT_WATCH,
    },
    {
      name: "status APPROVAL_READY routes to the final-approval gate",
      state: { ...baseState, status: DEV_LOOP_STATUS.APPROVAL_READY },
      gate: DEV_LOOP_GATE.FINAL_APPROVAL,
      // Final-approval routing additionally requires clean current-head
      // pre_approval_gate evidence; supplying it isolates the precedence
      // claim under test (the lifecycle gate wins over the review intercept).
      gateReviewEvidence: buildCleanPreApprovalGateEvidence(),
    },
    {
      name: "status MERGE_READY + NEEDS_CONFIRMATION routes to the merge-authorization wait",
      state: {
        ...baseState,
        status: DEV_LOOP_STATUS.MERGE_READY,
        authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
      },
      gate: DEV_LOOP_GATE.WAITING_FOR_MERGE_AUTHORIZATION,
    },
  ];

  for (const testCase of cases) {
    const result = evaluatePublicDevLoopRouting({
      intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr },
      currentState: testCase.state,
      gateReviewEvidence: testCase.gateReviewEvidence ?? null,
    });
    assert.equal(result.selectedGate, testCase.gate, testCase.name);
    assert.notEqual(result.selectedGate, DEV_LOOP_GATE.REVIEW, testCase.name);
  }
});

test("review_pr wins over the ownership-derived write-capable gates (the plain-review intercept stays before them)", () => {
  const pr = 88;
  // `targetPreference: prefer_github_first` is required to reach the
  // ownership-derived gates at all: the router's own default `prefer_local`
  // (the same value this repo's `.devloops` `strategy: local-first` resolves in
  // production) fails closed to `fail_closed_reconcile` for an active PR path
  // before ownership is read.
  const routingOptions = { targetPreference: DEV_LOOP_TARGET_PREFERENCE.PREFER_GITHUB_FIRST };
  const baseState = {
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr },
    ownership: DEV_LOOP_ACTOR.COPILOT,
    nextActor: DEV_LOOP_ACTOR.USER,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
  };
  const cases = [
    {
      name: "copilot ownership",
      state: baseState,
      wouldRouteTo: DEV_LOOP_GATE.COPILOT_PR_FOLLOWUP,
    },
    {
      name: "external-human ownership",
      state: { ...baseState, ownership: DEV_LOOP_ACTOR.EXTERNAL_HUMAN, nextActor: DEV_LOOP_ACTOR.EXTERNAL_HUMAN },
      wouldRouteTo: DEV_LOOP_GATE.EXTERNAL_PR_FOLLOWUP,
    },
    {
      name: "reviewer ownership",
      state: { ...baseState, ownership: DEV_LOOP_ACTOR.REVIEWER, nextActor: DEV_LOOP_ACTOR.REVIEWER },
      wouldRouteTo: DEV_LOOP_GATE.REVIEWER_FIXER,
    },
    {
      name: "copilot ownership with a reviewer next actor",
      state: { ...baseState, nextActor: DEV_LOOP_ACTOR.REVIEWER },
      wouldRouteTo: DEV_LOOP_GATE.REVIEWER_FIXER,
    },
  ];

  for (const testCase of cases) {
    // Prove the state really would select a write-capable gate first, so the
    // precedence claim below is a contrast and not a tautology: an intercept
    // that slipped BELOW these checks would still be caught here.
    const withoutReview = evaluatePublicDevLoopRouting({
      intent: DEV_LOOP_PUBLIC_INTENT.CONTINUE_CURRENT,
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr },
      currentState: testCase.state,
      gateReviewEvidence: null,
      ...routingOptions,
    });
    assert.equal(withoutReview.selectedGate, testCase.wouldRouteTo, testCase.name);

    const result = evaluatePublicDevLoopRouting({
      intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr },
      currentState: testCase.state,
      gateReviewEvidence: null,
      ...routingOptions,
    });
    assert.equal(result.selectedGate, DEV_LOOP_GATE.REVIEW, testCase.name);
    assert.equal(result.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.REVIEW, testCase.name);
  }
});

test("authoritative startup/resume bundle fails closed for review_pr with each non-PR canonical target", () => {
  const common = {
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    loopState: "active",
  };

  const issueTarget = resolveAuthoritativeStartupResumeBundle({
    ...common,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 93 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.ASSIGNED_TO_COPILOT,
  });

  const issueWithLinkedPr = resolveAuthoritativeStartupResumeBundle({
    ...common,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 89, linkedPr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
  });

  const localBranch = resolveAuthoritativeStartupResumeBundle({
    ...common,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.LOCAL_BRANCH, branch: "feature/issue-86" },
      ownership: DEV_LOOP_ACTOR.LOCAL,
      nextActor: DEV_LOOP_ACTOR.LOCAL,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  const localPhase = resolveAuthoritativeStartupResumeBundle({
    ...common,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.LOCAL_PHASE, issue: 86, phase: "issue-86" },
      ownership: DEV_LOOP_ACTOR.LOCAL,
      nextActor: DEV_LOOP_ACTOR.LOCAL,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
  });

  for (const bundle of [issueTarget, issueWithLinkedPr, localBranch, localPhase]) {
    assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
    assert.equal(bundle.selectedStrategy, null);
    assert.match(bundle.reason, /requires a valid canonical PR state/);
  }
});

test("absent the ui-review intent, a copilot PR target still routes to copilot follow-up", () => {
  const prState = {
    target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
    ownership: DEV_LOOP_ACTOR.COPILOT,
    nextActor: DEV_LOOP_ACTOR.USER,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
  };
  const routed = evaluatePublicDevLoopRouting({
    intent: DEV_LOOP_PUBLIC_INTENT.CONTINUE_CURRENT,
    currentState: prState,
    targetPreference: DEV_LOOP_TARGET_PREFERENCE.PREFER_GITHUB_FIRST,
  });
  assert.equal(routed.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP);
});

// A bundle input that resolves on its own (see the routed-state test above). Each fail-closed
// test below overrides exactly one field, so the refusal cannot come from an unrelated gap.
function resolvableBundleInput(overrides = {}) {
  return {
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 89, linkedPr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "unresolved_feedback_present",
    ...overrides,
  };
}

test("authoritative startup/resume bundle fails closed when issue linkage is missing", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle(resolvableBundleInput({ issueLinkageResolution: undefined }));

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.equal(bundle.loopState, "unresolved_feedback_present");
  assert.match(bundle.nextAction, /reconcile/i);
});

test("review_pr_ui on a non-PR canonical target reconciles in the startup bundle and selects no write-capable strategy", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.LOCAL_PHASE, issue: 5, phase: "issue-5" },
      ownership: DEV_LOOP_ACTOR.LOCAL,
      nextActor: DEV_LOOP_ACTOR.LOCAL,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    loopState: "local_active",
  });
  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
  assert.match(bundle.reason, /review_pr_ui/);
});

test("a startup reconcile reports the requested executionMode and the passed loopState", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    issueReadiness: "not-a-readiness",
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    loopState: "unresolved_feedback_present",
  });
  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.executionMode, DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO);
  assert.equal(bundle.loopState, "unresolved_feedback_present");
});

test("an early startup reconcile on an invalid targetPreference reports the passed loopState", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, pr: 1234 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    targetPreference: "bogus",
    loopState: "unresolved_feedback_present",
  });
  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.loopState, "unresolved_feedback_present");
});

test("authoritative startup/resume bundle fails closed on target identity conflicts", () => {
  const input = resolvableBundleInput();
  assert.equal(resolveAuthoritativeStartupResumeBundle(input).bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  const bundle = resolveAuthoritativeStartupResumeBundle(resolvableBundleInput({
    currentState: { ...input.currentState, target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 89, linkedPr: 92, pr: 99 } },
  }));

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
});

test("authoritative startup/resume bundle fails closed on malformed conflicting target identity fields", () => {
  const input = resolvableBundleInput();
  const issueBundle = resolveAuthoritativeStartupResumeBundle(resolvableBundleInput({
    currentState: { ...input.currentState, target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 89, linkedPr: 92, pr: "99" } },
  }));

  const prInput = {
    currentState: { ...input.currentState, target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 } },
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
  };
  assert.equal(resolveAuthoritativeStartupResumeBundle(resolvableBundleInput(prInput)).bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  const prBundle = resolveAuthoritativeStartupResumeBundle(resolvableBundleInput({
    ...prInput,
    currentState: { ...prInput.currentState, target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92, linkedPr: "101" } },
  }));

  assert.equal(issueBundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(prBundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
});

test("authoritative startup/resume bundle fails closed when artifact state is missing", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "unresolved_feedback_present",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.artifactState, null);
});

test("authoritative startup/resume bundle fails closed on artifact state conflicts", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.MERGED,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "unresolved_feedback_present",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.artifactState, DEV_LOOP_ARTIFACT_STATE.MERGED);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
});

test("authoritative startup/resume bundle fails closed on invalid explicit issue linkage resolution", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: "bogus",
    loopState: "unresolved_feedback_present",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /invalid issue↔PR linkage resolution/i);
});

test("authoritative startup/resume bundle fails closed when loop state is missing or unknown", () => {
  const missingBundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
  });

  const unknownBundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "UnKnOwN",
  });

  assert.equal(missingBundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(unknownBundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(missingBundle.loopState, "unknown");
  assert.equal(unknownBundle.loopState, "unknown");
});

test("authoritative startup/resume bundle assigns now when an authorized issue is ready but unassigned", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 93 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.UNASSIGNED,
    loopState: "active",
  });

  assert.equal(bundle.issueAssignmentSeam, DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.READY_ASSIGN_NOW);
  assert.equal(
    bundle.nextAction,
    "Issue #93 is ready and still unassigned; assign copilot-swe-agent now before PR/bootstrap/watch follow-up.",
  );
});

test("authoritative startup/resume bundle fails closed when routing cannot resolve a strategy", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.MAINTAINER,
      nextActor: DEV_LOOP_ACTOR.MAINTAINER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "awaiting_triage",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.NONE);
});

test("authoritative startup/resume bundle preserves inspect-state semantics when requested", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.INSPECT_STATE,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "unresolved_feedback_present",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.INSPECT);
  assert.match(bundle.nextAction, /Describe the canonical state/i);
});

test("authoritative startup/resume bundle keeps durable wait semantics for linked-PR bootstrap wait states", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 177, linkedPr: 179 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: buildVisibleAsyncRun("run-179"),
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.selectedGate, DEV_LOOP_GATE.WAIT_WATCH);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.WAIT);
  assert.equal(bundle.executionMode, DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO);
  assert.equal(bundle.waitSemantics, DEV_LOOP_WAIT_SEMANTICS.AUTO_HEALTHY_WAIT);
  assert.deepEqual(bundle.waitTimeoutPolicy, EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY);
  assert.equal(bundle.asyncRun?.runId, "run-179");
  assert.equal(bundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.PR);
  assert.equal(bundle.activeArtifact.issue, 177);
  assert.equal(bundle.activeArtifact.pr, 179);
  assert.match(bundle.nextAction, /remain in durable auto ownership/i);
});

test("authoritative startup/resume bundle reroutes stale bootstrap wait state when refreshed loop state reports linked PR ready", () => {
  const input = {
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 176, linkedPr: 178 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    asyncRun: buildVisibleAsyncRun("run-178"),
  };

  const waitingBundle = resolveAuthoritativeStartupResumeBundle({
    ...input,
    loopState: "waiting_for_initial_copilot_implementation",
  });
  const readyBundle = resolveAuthoritativeStartupResumeBundle({
    ...input,
    loopState: "linked_pr_ready_for_followup",
  });

  assert.equal(waitingBundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(waitingBundle.selectedGate, DEV_LOOP_GATE.WAIT_WATCH);
  assert.equal(waitingBundle.routeKind, DEV_LOOP_ROUTE_KIND.WAIT);
  assert.equal(waitingBundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.PR);
  assert.equal(waitingBundle.activeArtifact.pr, 178);

  assert.equal(readyBundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(readyBundle.selectedGate, DEV_LOOP_GATE.COPILOT_PR_FOLLOWUP);
  assert.equal(readyBundle.routeKind, DEV_LOOP_ROUTE_KIND.ROUTE);
  assert.equal(readyBundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP);
  assert.equal(readyBundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.PR);
  assert.equal(readyBundle.activeArtifact.issue, 176);
  assert.equal(readyBundle.activeArtifact.pr, 178);
  assert.equal(readyBundle.executionMode, DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO);
  assert.equal(readyBundle.waitSemantics, DEV_LOOP_WAIT_SEMANTICS.DEFAULT);
  assert.equal(readyBundle.asyncRun?.runId, "run-178");
  assert.equal(readyBundle.canonicalState.target.kind, DEV_LOOP_TARGET_KIND.PR);
  assert.equal(readyBundle.canonicalState.status, DEV_LOOP_STATUS.ACTIVE);
  assert.equal(readyBundle.loopState, "linked_pr_ready_for_followup");
  assert.match(readyBundle.nextAction, /Copilot PR follow-up strategy/i);
});

test("authoritative startup/resume bundle fails closed when linked-pr-ready refresh facts are contradictory", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 176 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    loopState: "linked_pr_ready_for_followup",
    asyncRun: buildVisibleAsyncRun("run-178"),
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /linked_pr_ready_for_followup.*conflicts/i);
});


test("authoritative startup/resume bundle fails closed when refreshed bootstrap state reports a prior linked PR closed unmerged", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 130 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.ASSIGNED_TO_COPILOT,
    loopState: "prior_linked_pr_closed_unmerged",
    asyncRun: buildVisibleAsyncRun("run-149"),
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /prior linked PR.*closed unmerged/i);
});

test("authoritative startup/resume bundle preserves inspect routing in durable_auto mode", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.INSPECT_STATE,
    mode: DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 177, linkedPr: 179 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: buildVisibleAsyncRun("run-180"),
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.selectedGate, DEV_LOOP_GATE.WAIT_WATCH);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.INSPECT);
  assert.equal(bundle.executionMode, DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO);
  assert.equal(bundle.waitSemantics, DEV_LOOP_WAIT_SEMANTICS.AUTO_HEALTHY_WAIT);
  assert.deepEqual(bundle.waitTimeoutPolicy, EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY);
  assert.equal(bundle.asyncRun?.runId, "run-180");
  assert.match(bundle.nextAction, /Describe the canonical state/i);
});

test("authoritative startup/resume bundle fails closed when durable auto has no visible async run", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 177, linkedPr: 179 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /visible registered Pi-managed async run id/i);
});

test("authoritative startup/resume bundle fails closed on detached-process async fallback", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 186, linkedPr: 188 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: {
      kind: "detached_process",
      visible: false,
    },
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /detached local background processes do not satisfy the async-start contract/i);
});

test("authoritative startup/resume bundle fails closed on uninspectable pi-managed async run evidence", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 186, linkedPr: 188 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: {
      kind: "pi_managed_run",
      runId: "run-188",
      visible: true,
      inspectionState: "uninspectable",
    },
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /uninspectable.*no child message route registered/i);
});

test("authoritative startup/resume bundle fails closed on asyncRun with unrecognized kind", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 186, linkedPr: 188 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: { kind: "tmux_session", runId: "x", visible: true },
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /invalid async-run registration/i);
});

test("authoritative startup/resume bundle fails closed on pi_managed_run with null runId", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 186, linkedPr: 188 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: { kind: "pi_managed_run", runId: null, visible: true },
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /visible registered Pi-managed async run id/i);
});

test("authoritative startup/resume bundle fails closed on pi_managed_run with visible=false", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 186, linkedPr: 188 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.WAITING,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR,
    loopState: "waiting_for_initial_copilot_implementation",
    asyncRun: { kind: "pi_managed_run", runId: "run-99", visible: false },
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /visible registered Pi-managed async run id/i);
});

test("authoritative startup/resume bundle fails closed on invalid explicit intent", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    intent: "bogus_intent",
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.PR, issue: 89, pr: 92 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    artifactState: DEV_LOOP_ARTIFACT_STATE.OPEN,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "unresolved_feedback_present",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /invalid public dev-loop intent/i);
});

test("targetPreference: PREFER_LOCAL with issue target produces LOCAL_IMPLEMENTATION bundle", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    targetPreference: DEV_LOOP_TARGET_PREFERENCE.PREFER_LOCAL,
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 99 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.ASSIGNED_TO_COPILOT,
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    loopState: "awaiting_triage",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.ROUTE);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.LOCAL_IMPLEMENTATION);
  assert.match(bundle.nextAction, /local implementation strategy/i);
});

test("invalid targetPreference produces NEEDS_RECONCILE whose reason references allowed values text", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    targetPreference: "bogus",
    currentState: {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 99 },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.COPILOT,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    },
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.ASSIGNED_TO_COPILOT,
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    loopState: "awaiting_triage",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.match(bundle.reason, /invalid targetPreference/i);
  assert.match(bundle.reason, /allowed values/i);
});

test("authoritative startup/resume bundle auto-synthesizes canonical state from issue shorthand — start_issue_locally", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    issue: 484,
    intent: DEV_LOOP_PUBLIC_INTENT.START_ISSUE_LOCALLY,
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE,
    loopState: "awaiting_triage",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.LOCAL_PHASE);
  assert.equal(bundle.activeArtifact.issue, 484);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.LOCAL_IMPLEMENTATION);
  assert.match(bundle.nextAction, /local implementation strategy/i);
});

test("authoritative startup/resume bundle auto-synthesizes canonical state from issue shorthand — start_on_issue", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    issue: 485,
    intent: DEV_LOOP_PUBLIC_INTENT.START_ON_ISSUE,
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.ASSIGNED_TO_COPILOT,
    loopState: "awaiting_triage",
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED);
  assert.equal(bundle.activeArtifact.kind, DEV_LOOP_TARGET_KIND.ISSUE);
  assert.equal(bundle.activeArtifact.issue, 485);
  assert.equal(bundle.selectedStrategy, INTERNAL_DEV_LOOP_STRATEGY.ISSUE_INTAKE);
  assert.match(bundle.nextAction, /issue #485 is ready/i);
});

test("authoritative startup/resume bundle falls back to reconcile when issue shorthand has no intent", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    issue: 486,
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
});

test("authoritative startup/resume bundle falls back to reconcile when issue shorthand uses unsupported intent", () => {
  const bundle = resolveAuthoritativeStartupResumeBundle({
    issue: 487,
    intent: DEV_LOOP_PUBLIC_INTENT.CONTINUE_ON_PR,
  });

  assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE);
  assert.equal(bundle.routeKind, DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE);
});

test("authoritative startup/resume bundle substitutes a shorthand state only when no state is given", () => {
  const facts = {
    issue: 86,
    artifactState: DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE,
    issueLinkageResolution: DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR,
    issueReadiness: DEV_LOOP_ISSUE_READINESS.READY,
    issueAssignmentState: DEV_LOOP_ISSUE_ASSIGNMENT_STATE.UNASSIGNED,
    loopState: "active",
  };
  const actors = {
    ownership: DEV_LOOP_ACTOR.COPILOT,
    nextActor: DEV_LOOP_ACTOR.COPILOT,
    status: DEV_LOOP_STATUS.ACTIVE,
    authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
  };
  const issue = { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: 86 };
  const { START_ON_ISSUE, START_ISSUE_LOCALLY } = DEV_LOOP_PUBLIC_INTENT;

  for (const [intent, issueLinkageResolution] of [
    [START_ON_ISSUE, facts.issueLinkageResolution],
    [START_ISSUE_LOCALLY, undefined],
  ]) {
    const bundle = resolveAuthoritativeStartupResumeBundle({ ...facts, intent, issueLinkageResolution });
    assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED, intent);
  }

  for (const [intent, currentState] of [
    [START_ON_ISSUE, actors],
    [START_ON_ISSUE, { ...actors, target: { ...issue, pr: 88 } }],
    [START_ON_ISSUE, { ...actors, target: { ...issue, linkedPr: "88" } }],
    [START_ISSUE_LOCALLY, actors],
    [START_ON_ISSUE, null],
  ]) {
    const bundle = resolveAuthoritativeStartupResumeBundle({ ...facts, intent, currentState });
    assert.equal(bundle.bundleKind, DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE, JSON.stringify(currentState));
    assert.match(bundle.reason, /requires a valid canonical current state/);
  }
});
