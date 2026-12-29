import {
  evaluateRetrospectiveGate,
  normalizeRetrospectiveCheckpointState,
  normalizeCheckpointCycleIdentity,
  normalizeRetroProvenance,
  resolveCheckpointStateFromArtifact,
  RETROSPECTIVE_PROVENANCE,
} from "./retrospective-checkpoint.mts";
import {
  EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY,
  PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY,
} from "./timeout-policy.mts";
import { trimmedOrNull } from "./normalize.mts";
import { normalizeGateReviewVerdict } from "./policy-constants.mts";
import {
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
  INTERNAL_DEV_LOOP_STRATEGY,
  PUBLIC_DEV_LOOP_ENTRYPOINT,
} from "./public-dev-loop-routing-contract.mts";

export * from "./public-dev-loop-routing-contract.mts";

// Re-exported so script-layer callers (e.g. scripts/loop/_retrospective-checkpoint.mts and
// checkpoint-contract.mjs) can normalize a checkpoint cycle identity and
// resolve a durable checkpoint artifact's state through the public routing
// surface, without retrospective-checkpoint.mts itself becoming a public
// package export (see skills/docs/retrospective-checkpoint-contract.md).
export {
  normalizeCheckpointCycleIdentity,
  normalizeRetroProvenance,
  resolveCheckpointStateFromArtifact,
  RETROSPECTIVE_PROVENANCE,
};

const COPILOT_ISSUE_ASSIGNEE = "copilot-swe-agent";

// Caller input and resolver facts are parsed JSON; each field is checked where it is read.
type Json = Record<string, any>;

interface CanonicalTarget {
  kind: string;
  issue: number | null;
  pr: number | null;
  linkedPr: number | null;
  branch: string | null;
  phase: string | null;
}

interface CanonicalState {
  target: CanonicalTarget;
  ownership: string;
  nextActor: string;
  status: string;
  authorization: string;
}

type TimeoutPolicy = Readonly<{ classification?: string; defaultTimeoutMs?: number }> | null;

interface RouteResult {
  selectedGate: string;
  routeKind: string;
  selectedStrategy: string | null;
  executionMode: string;
  waitSemantics: string;
  waitTimeoutPolicy: TimeoutPolicy;
  canonicalState: CanonicalState | null;
  issueAssignmentSeam: string;
  nextAction: string;
  reason: string;
}

// A route result before buildResult applies its defaults.
type RouteInput = Pick<RouteResult, "selectedGate" | "routeKind" | "selectedStrategy" | "canonicalState" | "nextAction" | "reason">
  & Partial<Pick<RouteResult, "executionMode" | "waitSemantics" | "waitTimeoutPolicy" | "issueAssignmentSeam">>;

interface ContractTraceInput {
  publicEntrypoint?: string;
  selectedGate: string;
  routeKind: string;
  selectedStrategy: string | null;
  executionMode: string;
  waitSemantics: string;
  waitTimeoutPolicy: TimeoutPolicy;
  canonicalState: CanonicalState | null;
  reason: string;
  boundary?: Json | null;
}

interface ReconcileInput {
  reason: string;
  canonicalState?: CanonicalState | null;
  issueLinkageResolution?: string | null;
  artifactState?: string | null;
  loopState?: string | null;
  nextAction?: string;
  executionMode?: string;
  waitSemantics?: string;
  waitTimeoutPolicy?: TimeoutPolicy;
  asyncRun?: Json | null;
}

const TARGET_KIND_SET = new Set<string>(Object.values(DEV_LOOP_TARGET_KIND));
const ACTOR_SET = new Set<string>(Object.values(DEV_LOOP_ACTOR));
const STATUS_SET = new Set<string>(Object.values(DEV_LOOP_STATUS));
const AUTHORIZATION_SET = new Set<string>(Object.values(DEV_LOOP_AUTHORIZATION));
const INTENT_SET = new Set<string>(Object.values(DEV_LOOP_PUBLIC_INTENT));
const ARTIFACT_STATE_SET = new Set<string>(Object.values(DEV_LOOP_ARTIFACT_STATE));
const ISSUE_LINKAGE_RESOLUTION_SET = new Set<string>(Object.values(DEV_LOOP_ISSUE_LINKAGE_RESOLUTION));
const ISSUE_READINESS_SET = new Set<string>(Object.values(DEV_LOOP_ISSUE_READINESS));
const ISSUE_ASSIGNMENT_STATE_SET = new Set<string>(Object.values(DEV_LOOP_ISSUE_ASSIGNMENT_STATE));
const VARIATION_MODE_SET = new Set<string>(DEV_LOOP_VARIATION_PARAMETER_CONTRACT.allowedModeValues);
const TARGET_PREFERENCE_SET = new Set<string>(DEV_LOOP_VARIATION_PARAMETER_CONTRACT.allowedTargetPreferenceValues);
const ALLOWED_MODE_VALUES_TEXT = DEV_LOOP_VARIATION_PARAMETER_CONTRACT.allowedModeValues.join(", ");
const ALLOWED_TARGET_PREFERENCE_VALUES_TEXT = DEV_LOOP_VARIATION_PARAMETER_CONTRACT.allowedTargetPreferenceValues.join(", ");
const LINKED_PR_READY_FOR_FOLLOWUP_LOOP_STATE = "linked_pr_ready_for_followup";
const PRIOR_LINKED_PR_CLOSED_UNMERGED_LOOP_STATE = "prior_linked_pr_closed_unmerged";

function normalizeIntent(intent: unknown) {
  const normalized = typeof intent === "string" ? intent.trim().toLowerCase() : "";
  return INTENT_SET.has(normalized) ? normalized : null;
}

function normalizeTarget(target: Json | null | undefined): CanonicalTarget | null {
  if (!target || typeof target !== "object") {
    return null;
  }

  const kind = typeof target.kind === "string" ? target.kind.trim().toLowerCase() : "";
  if (!TARGET_KIND_SET.has(kind)) {
    return null;
  }

  const issue = Number.isInteger(target.issue) && target.issue > 0 ? target.issue : null;
  const hasPr = Object.hasOwn(target, "pr") && target.pr !== null && target.pr !== undefined;
  const pr = Number.isInteger(target.pr) && target.pr > 0 ? target.pr : null;
  const hasLinkedPr = Object.hasOwn(target, "linkedPr") && target.linkedPr !== null && target.linkedPr !== undefined;
  const linkedPr = Number.isInteger(target.linkedPr) && target.linkedPr > 0 ? target.linkedPr : null;
  const branch = trimmedOrNull(target.branch);
  const phase = trimmedOrNull(target.phase);

  if (kind === DEV_LOOP_TARGET_KIND.ISSUE && issue === null) {
    return null;
  }
  if (kind === DEV_LOOP_TARGET_KIND.ISSUE && hasLinkedPr && linkedPr === null) {
    return null;
  }
  if (kind === DEV_LOOP_TARGET_KIND.ISSUE && hasPr) {
    return null;
  }
  if (kind === DEV_LOOP_TARGET_KIND.PR && pr === null) {
    return null;
  }
  if (kind === DEV_LOOP_TARGET_KIND.PR && hasLinkedPr) {
    return null;
  }
  if (kind === DEV_LOOP_TARGET_KIND.LOCAL_BRANCH && branch === null) {
    return null;
  }
  if (kind === DEV_LOOP_TARGET_KIND.LOCAL_PHASE && phase === null && issue === null) {
    return null;
  }

  return { kind, issue, pr, linkedPr, branch, phase };
}

function normalizeActor(value: unknown) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ACTOR_SET.has(normalized) ? normalized : null;
}

function normalizeGateReviewEvidence(evidence: Json | null | undefined) {
  if (evidence === undefined || evidence === null) {
    return null;
  }
  if (typeof evidence !== "object") {
    return null;
  }

  const preApprovalGate = evidence.preApprovalGate;
  if (!preApprovalGate || typeof preApprovalGate !== "object") {
    return null;
  }

  return {
    currentHeadSha: trimmedOrNull(evidence.currentHeadSha),
    preApprovalGate: {
      visible: preApprovalGate.visible === true,
      headSha: trimmedOrNull(preApprovalGate.headSha),
      verdict: normalizeGateReviewVerdict(preApprovalGate.verdict),
    },
  };
}

function isFinalApprovalState(canonicalState: CanonicalState) {
  return canonicalState.status === DEV_LOOP_STATUS.APPROVAL_READY
    || canonicalState.status === DEV_LOOP_STATUS.MERGE_READY;
}

function hasCleanVisibleCurrentHeadPreApprovalGate(gateReviewEvidence: ReturnType<typeof normalizeGateReviewEvidence>) {
  return gateReviewEvidence !== null
    && gateReviewEvidence.currentHeadSha !== null
    && gateReviewEvidence.preApprovalGate.visible
    && gateReviewEvidence.preApprovalGate.verdict === "clean"
    && gateReviewEvidence.preApprovalGate.headSha === gateReviewEvidence.currentHeadSha;
}

function normalizeState(currentState: Json | null | undefined): CanonicalState | null {
  if (!currentState || typeof currentState !== "object") {
    return null;
  }

  const target = normalizeTarget(currentState.target);
  const ownership = normalizeActor(currentState.ownership);
  const nextActor = normalizeActor(currentState.nextActor);
  const status = typeof currentState.status === "string" ? currentState.status.trim().toLowerCase() : "";
  const authorization =
    typeof currentState.authorization === "string" ? currentState.authorization.trim().toLowerCase() : "";

  if (!target || !ownership || !nextActor || !STATUS_SET.has(status) || !AUTHORIZATION_SET.has(authorization)) {
    return null;
  }

  return { target, ownership, nextActor, status, authorization };
}

function enumOrNull(set: ReadonlySet<string>, value: unknown) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return set.has(normalized) ? normalized : null;
}

function normalizeOptionalLoopState(value: unknown) {
  if (value === undefined || value === null) {
    return null;
  }
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized.length === 0 || normalized.toLowerCase() === "unknown") {
    return null;
  }
  return normalized;
}

function normalizeAsyncRunId(value: unknown) {
  const asString = trimmedOrNull(value);
  if (asString !== null) return asString;
  return null;
}

function normalizeAsyncRun(value: Json | null | undefined) {
  if (value === undefined || value === null) {
    return null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }

  const kind = typeof value.kind === "string" ? value.kind.trim().toLowerCase() : "";
  if (kind !== "pi_managed_run" && kind !== "detached_process") {
    return null;
  }
  const hasInspectionState = value.inspectionState !== undefined && value.inspectionState !== null;
  const inspectionState = hasInspectionState
    ? (typeof value.inspectionState === "string" ? value.inspectionState.trim().toLowerCase() : "")
    : null;
  if (
    hasInspectionState
    && inspectionState !== "visible"
    && inspectionState !== "hidden"
    && inspectionState !== "stale"
    && inspectionState !== "uninspectable"
    && inspectionState !== "missing"
  ) {
    return null;
  }

  return {
    kind,
    runId: normalizeAsyncRunId(value.runId),
    visible: value.visible === true,
    inspectionState,
  };
}


function applyRetrospectiveCheckpointGate(result: RouteResult, checkpointState: unknown, checkpointStateProvided: boolean): RouteResult {
  if (!checkpointStateProvided) {
    return result;
  }

  // The read-only review route is informational and non-lifecycle: it never
  // starts or resumes a qualifying lifecycle run, so the retrospective
  // checkpoint (scoped to those starts) must not gate it.
  if (result.selectedGate === DEV_LOOP_GATE.REVIEW) {
    return result;
  }

  return evaluateRetrospectiveGate({
    checkpointState,
    proposedRouting: result,
  });
}

function resolveStopClassification({ selectedGate, routeKind, canonicalState = null }: { selectedGate: string; routeKind: string; canonicalState?: CanonicalState | null }) {
  if (routeKind === DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE || selectedGate === DEV_LOOP_GATE.FAIL_CLOSED_RECONCILE) {
    return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.RECONCILE;
  }

  if (routeKind === DEV_LOOP_ROUTE_KIND.INSPECT) {
    return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.INSPECT;
  }

  if (routeKind === DEV_LOOP_ROUTE_KIND.WAIT) {
    return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.HEALTHY_WAIT;
  }

  if (selectedGate === DEV_LOOP_GATE.STOP_DONE_TERMINAL || canonicalState?.status === DEV_LOOP_STATUS.DONE) {
    return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.TERMINAL;
  }

  if (selectedGate === DEV_LOOP_GATE.WAITING_FOR_MERGE_AUTHORIZATION) {
    return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.AUTHORIZATION_GATED;
  }

  if (selectedGate === DEV_LOOP_GATE.STOP_BLOCKED_OR_NOT_AUTHORIZED) {
    return canonicalState?.status === DEV_LOOP_STATUS.BLOCKED
      ? DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.BLOCKED
      : DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.AUTHORIZATION_GATED;
  }

  if (routeKind === DEV_LOOP_ROUTE_KIND.STOP) {
    return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.BLOCKED;
  }

  return DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION.ROUTED_FOLLOWUP;
}

function buildContractTrace({
  publicEntrypoint = PUBLIC_DEV_LOOP_ENTRYPOINT,
  selectedGate,
  routeKind,
  selectedStrategy,
  executionMode,
  waitSemantics,
  waitTimeoutPolicy,
  canonicalState,
  reason,
  boundary = null,
}: ContractTraceInput) {
  const effectiveTimeoutMs = waitTimeoutPolicy?.defaultTimeoutMs ?? null;
  return {
    publicEntrypoint,
    decision: {
      selectedGate,
      routeKind,
      selectedStrategy,
      executionMode,
      contractClassification: resolveStopClassification({ selectedGate, routeKind, canonicalState }),
      contractJustification: reason,
    },
    waitStrategy: {
      selectedStrategy: routeKind === DEV_LOOP_ROUTE_KIND.WAIT ? selectedStrategy : null,
      waitSemantics,
      waitMode: routeKind === DEV_LOOP_ROUTE_KIND.WAIT ? "persistent_watch" : "not_applicable",
      timeoutPolicyClassification: waitTimeoutPolicy?.classification ?? null,
      effectiveTimeoutMs,
      effectivePollIntervalMs: null,
    },
    stopReason: {
      classification: resolveStopClassification({ selectedGate, routeKind, canonicalState }),
      terminal: selectedGate === DEV_LOOP_GATE.STOP_DONE_TERMINAL || canonicalState?.status === DEV_LOOP_STATUS.DONE,
      reason,
    },
    stateRefresh: boundary ?? null,
  };
}

function buildResult({
  selectedGate,
  routeKind,
  selectedStrategy,
  canonicalState,
  nextAction,
  reason,
  executionMode = DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF,
  waitSemantics = DEV_LOOP_WAIT_SEMANTICS.DEFAULT,
  waitTimeoutPolicy = null,
  issueAssignmentSeam = DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.NOT_APPLICABLE,
}: RouteInput): RouteResult {
  return {
    selectedGate,
    routeKind,
    selectedStrategy,
    executionMode,
    waitSemantics,
    waitTimeoutPolicy,
    canonicalState,
    issueAssignmentSeam,
    nextAction,
    reason,
  };
}

function buildReconcile(
  reason: string,
  canonicalState: CanonicalState | null = null,
  executionMode: string = DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF,
) {
  return buildResult({
    selectedGate: DEV_LOOP_GATE.FAIL_CLOSED_RECONCILE,
    routeKind: DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
    executionMode,
    canonicalState,
    nextAction: "Stop and reconcile the canonical current state before choosing an internal strategy.",
    reason,
  });
}

function toRoutableCanonicalState(canonicalState: CanonicalState): CanonicalState {
  if (canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.ISSUE || canonicalState.target.linkedPr === null) {
    return canonicalState;
  }

  return {
    ...canonicalState,
    target: {
      kind: DEV_LOOP_TARGET_KIND.PR,
      issue: canonicalState.target.issue,
      pr: canonicalState.target.linkedPr,
      linkedPr: null,
      branch: null,
      phase: null,
    },
  };
}

function selectGateForState(canonicalState: CanonicalState, { uiReviewRequested = false, reviewRequested = false, uxRefineRequested = false } = {}) {
  if (canonicalState.status === DEV_LOOP_STATUS.BLOCKED || canonicalState.authorization === DEV_LOOP_AUTHORIZATION.NOT_AUTHORIZED) {
    return DEV_LOOP_GATE.STOP_BLOCKED_OR_NOT_AUTHORIZED;
  }

  if (canonicalState.status === DEV_LOOP_STATUS.DONE) {
    return DEV_LOOP_GATE.STOP_DONE_TERMINAL;
  }

  if (
    canonicalState.status === DEV_LOOP_STATUS.MERGE_READY
    && canonicalState.authorization === DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION
  ) {
    return DEV_LOOP_GATE.WAITING_FOR_MERGE_AUTHORIZATION;
  }

  if (
    canonicalState.status === DEV_LOOP_STATUS.APPROVAL_READY ||
    canonicalState.status === DEV_LOOP_STATUS.MERGE_READY
  ) {
    return DEV_LOOP_GATE.FINAL_APPROVAL;
  }

  if (canonicalState.status === DEV_LOOP_STATUS.WAITING) {
    return DEV_LOOP_GATE.WAIT_WATCH;
  }

  if (
    canonicalState.target.kind === DEV_LOOP_TARGET_KIND.LOCAL_BRANCH ||
    canonicalState.target.kind === DEV_LOOP_TARGET_KIND.LOCAL_PHASE
  ) {
    return DEV_LOOP_GATE.LOCAL_IMPLEMENTATION;
  }

  // An explicit UX-refinement request is read-only and part of the grill, so it intercepts an issue target ahead of intake.
  if (uxRefineRequested && canonicalState.target.kind === DEV_LOOP_TARGET_KIND.ISSUE) {
    return DEV_LOOP_GATE.UX_REFINE;
  }

  if (canonicalState.target.kind === DEV_LOOP_TARGET_KIND.ISSUE) {
    return DEV_LOOP_GATE.ISSUE_INTAKE;
  }

  // An explicit plain-review request intercepts a PR target ahead of the
  // ownership-derived PR gates: the read-only review is requested regardless
  // of who owns the PR. It stays after the authoritative lifecycle stop/terminal/
  // approval/waiting gates so it can never bypass them. Absent the signal this
  // branch is inert, so existing routes stay byte-identical.
  if (reviewRequested && canonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR) {
    return DEV_LOOP_GATE.REVIEW;
  }

  // An explicit UI-review request intercepts a PR target ahead of the
  // ownership-derived PR gates: the running-app review is requested regardless
  // of who owns the PR. It stays after the authoritative lifecycle stop/terminal/
  // approval/waiting gates so it can never bypass them. Absent the signal this
  // branch is inert, so existing routes stay byte-identical.
  if (uiReviewRequested && canonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR) {
    return DEV_LOOP_GATE.UI_REVIEW;
  }

  if (canonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR && canonicalState.ownership === DEV_LOOP_ACTOR.EXTERNAL_HUMAN) {
    return DEV_LOOP_GATE.EXTERNAL_PR_FOLLOWUP;
  }

  if (
    canonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR &&
    (canonicalState.ownership === DEV_LOOP_ACTOR.REVIEWER || canonicalState.nextActor === DEV_LOOP_ACTOR.REVIEWER)
  ) {
    return DEV_LOOP_GATE.REVIEWER_FIXER;
  }

  if (canonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR && canonicalState.ownership === DEV_LOOP_ACTOR.COPILOT) {
    return DEV_LOOP_GATE.COPILOT_PR_FOLLOWUP;
  }

  return DEV_LOOP_GATE.FAIL_CLOSED_RECONCILE;
}

function isCopilotFirstIssueFlow(canonicalState: CanonicalState) {
  return canonicalState.target.kind === DEV_LOOP_TARGET_KIND.ISSUE && canonicalState.ownership === DEV_LOOP_ACTOR.COPILOT;
}

function buildIssueClarificationStopNextAction(issueNumber: number | null) {
  return `Issue #${issueNumber} is not ready yet; ask focused clarification questions and stop before assigning ${COPILOT_ISSUE_ASSIGNEE}.`;
}

function buildIssueAssignmentNowNextAction(issueNumber: number | null) {
  return `Issue #${issueNumber} is ready and still unassigned; assign ${COPILOT_ISSUE_ASSIGNEE} now before PR/bootstrap/watch follow-up.`;
}

function buildIssueAssignedContinueNextAction(issueNumber: number | null) {
  return `Issue #${issueNumber} is ready and already assigned to ${COPILOT_ISSUE_ASSIGNEE}; continue into PR/bootstrap/watch follow-up work.`;
}

function resolveCopilotFirstIssueAssignmentSeam(canonicalState: CanonicalState, issueReadiness: string | null, issueAssignmentState: string | null) {
  if (issueReadiness === DEV_LOOP_ISSUE_READINESS.NEEDS_CLARIFICATION) {
    return {
      issueAssignmentSeam: DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.NEEDS_REFINEMENT,
      routeKind: DEV_LOOP_ROUTE_KIND.STOP,
      nextAction: buildIssueClarificationStopNextAction(canonicalState.target.issue),
    };
  }

  if (issueAssignmentState === DEV_LOOP_ISSUE_ASSIGNMENT_STATE.ASSIGNED_TO_COPILOT) {
    return {
      issueAssignmentSeam: DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.ASSIGNED_TO_COPILOT,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      nextAction: buildIssueAssignedContinueNextAction(canonicalState.target.issue),
    };
  }

  if (canonicalState.authorization === DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION) {
    return {
      issueAssignmentSeam: DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.READY_NEEDS_ASSIGNMENT_CONFIRMATION,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      nextAction: buildIssueAssignmentConfirmationNextAction(canonicalState.target.issue),
    };
  }

  return {
    issueAssignmentSeam: DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.READY_ASSIGN_NOW,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    nextAction: buildIssueAssignmentNowNextAction(canonicalState.target.issue),
  };
}

function routeForState(
  canonicalState: CanonicalState,
  {
    executionMode = DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF,
    issueReadiness = null,
    issueAssignmentState = null,
    gateReviewEvidence = null,
    targetPreference = null,
    uiReviewRequested = false,
    reviewRequested = false,
    uxRefineRequested = false,
  }: {
    executionMode?: string;
    issueReadiness?: string | null;
    issueAssignmentState?: string | null;
    gateReviewEvidence?: ReturnType<typeof normalizeGateReviewEvidence>;
    targetPreference?: string | null;
    uiReviewRequested?: boolean;
    reviewRequested?: boolean;
    uxRefineRequested?: boolean;
  } = {},
) {
  const routableCanonicalState = toRoutableCanonicalState(canonicalState);
  if (uxRefineRequested && (canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.ISSUE || canonicalState.target.linkedPr != null)) {
    return buildReconcile(
      "`refine_issue_ux` requires a valid canonical issue state without a linked PR; a non-issue canonical target or an issue with a linked PR must reconcile rather than route to a write-capable strategy.",
      routableCanonicalState,
      executionMode,
    );
  }
  // `review_pr` is PR-only at every entrypoint: a plain-review request paired
  // with a non-PR authoritative canonical target must fail closed rather than
  // silently selecting a write-capable strategy (issue_intake /
  // local_implementation). The check is against the authoritative target
  // (pre-normalization) so an issue-with-linked-PR target reconciles too.
  if ((reviewRequested || uiReviewRequested) && canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.PR) {
    return buildReconcile(
      `\`${uiReviewRequested ? "review_pr_ui" : "review_pr"}\` requires a valid canonical PR state; a non-PR canonical target must reconcile rather than route to a write-capable strategy.`,
      routableCanonicalState,
      executionMode,
    );
  }
  const selectedGate = selectGateForState(routableCanonicalState, { uiReviewRequested, reviewRequested, uxRefineRequested });
  if (
    selectedGate === DEV_LOOP_GATE.FINAL_APPROVAL
    && routableCanonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR
    && isFinalApprovalState(routableCanonicalState)
    && !hasCleanVisibleCurrentHeadPreApprovalGate(gateReviewEvidence)
  ) {
    return buildReconcile(
      "Final-approval routing requires explicit current-head `pre_approval_gate` evidence: (1) current head SHA identified, (2) a visible clean `pre_approval_gate` checkpoint verdict comment for that exact head SHA. CI green + resolved review threads + clean Copilot rereview are not sufficient substitutes. Do not suggest approval or merge without this proof; rerun the pre_approval_gate and confirm the checkpoint verdict comment before continuing.",
      routableCanonicalState,
      executionMode,
    );
  }

  if (selectedGate === DEV_LOOP_GATE.STOP_BLOCKED_OR_NOT_AUTHORIZED) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.STOP,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Stop for a human decision or authorization before continuing the dev loop.",
      reason: "The canonical state is blocked or not authorized for an automated state change.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.STOP_DONE_TERMINAL) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.STOP,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Report the terminal state and wait for a new work item.",
      reason: "The canonical state is already done.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.FINAL_APPROVAL) {
    const approvalNextAction = routableCanonicalState.status === DEV_LOOP_STATUS.APPROVAL_READY
      ? "Run only the final approval step for the current PR; do not treat approval as merge authorization."
      : "Merge is explicitly authorized for the current PR scope; run the final merge step.";
    const approvalReason = routableCanonicalState.status === DEV_LOOP_STATUS.APPROVAL_READY
      ? "Approval-ready states require an explicit approval decision before any merge authorization check."
      : "Merge-ready states with explicit merge authorization may proceed to merge.";
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.FINAL_APPROVAL,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: approvalNextAction,
      reason: approvalReason,
    });
  }

  if (selectedGate === DEV_LOOP_GATE.WAITING_FOR_MERGE_AUTHORIZATION) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.STOP,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Formal approval is complete; wait for explicit merge authorization for this PR scope before merging. If authorization wording is ambiguous, ask for an explicit merge decision.",
      reason: "Merge-ready states must stop and wait when merge authorization is still missing.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.WAIT_WATCH) {
    const isDurableAuto = executionMode === DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO;
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.WAIT,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.WAIT_WATCH,
      executionMode,
      waitSemantics: isDurableAuto
        ? DEV_LOOP_WAIT_SEMANTICS.AUTO_HEALTHY_WAIT
        : DEV_LOOP_WAIT_SEMANTICS.DEFAULT,
      waitTimeoutPolicy: isDurableAuto
        ? EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY
        : PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY,
      canonicalState: routableCanonicalState,
      nextAction: isDurableAuto
        ? "Remain in durable auto ownership while waiting on the same canonical state; do not escalate timeout/no-activity alone as attention."
        : "Keep waiting or watching against the same canonical state instead of switching public loop names.",
      reason: "Waiting states route to the shared wait/watch strategy.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.LOCAL_IMPLEMENTATION) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.LOCAL_IMPLEMENTATION,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the local implementation strategy for the current branch or phase slice.",
      reason: "Local branch/phase targets stay on the local implementation strategy.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.ISSUE_INTAKE) {
    if (targetPreference === DEV_LOOP_TARGET_PREFERENCE.PREFER_LOCAL) {
      const localPhase = routableCanonicalState.target.issue
        ? `issue-${routableCanonicalState.target.issue}`
        : null;
      const localTarget = {
        kind: DEV_LOOP_TARGET_KIND.LOCAL_PHASE,
        issue: routableCanonicalState.target.issue,
        pr: null,
        // Always null on this branch: a canonical target with a linked PR re-targets to the
        // PR route in `toRoutableCanonicalState` before gate selection, so no PR ownership
        // can reach this local phase target.
        linkedPr: null,
        branch: null,
        phase: localPhase,
      };
      return buildResult({
        selectedGate: DEV_LOOP_GATE.LOCAL_IMPLEMENTATION,
        routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
        selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.LOCAL_IMPLEMENTATION,
        executionMode,
        canonicalState: { ...routableCanonicalState, target: localTarget },
        nextAction: `Run the local implementation strategy for issue #${routableCanonicalState.target.issue} (tracker-backed local session).`,
        reason: "Issue targets with `targetPreference=prefer_local` route to local implementation instead of Copilot-first issue intake.",
      });
    }
    const copilotFirstIssueSeam = isCopilotFirstIssueFlow(routableCanonicalState)
      ? resolveCopilotFirstIssueAssignmentSeam(routableCanonicalState, issueReadiness, issueAssignmentState)
      : {
          issueAssignmentSeam: DEV_LOOP_ISSUE_ASSIGNMENT_SEAM.NOT_APPLICABLE,
          routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
          nextAction: "Normalize the issue, confirm scope, and determine whether an existing PR already exists.",
        };
    return buildResult({
      selectedGate,
      routeKind: copilotFirstIssueSeam.routeKind,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.ISSUE_INTAKE,
      executionMode,
      canonicalState: routableCanonicalState,
      issueAssignmentSeam: copilotFirstIssueSeam.issueAssignmentSeam,
      nextAction: copilotFirstIssueSeam.nextAction,
      reason: "Issue targets without a linked PR route to issue intake before PR follow-up.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.EXTERNAL_PR_FOLLOWUP) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.EXTERNAL_PR_FOLLOWUP,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the external-contributor PR follow-up strategy against the current PR state.",
      reason: "External-human PR ownership routes to the external PR follow-up strategy.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.REVIEWER_FIXER) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.REVIEWER_FIXER,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the reviewer/fixer strategy for the current PR.",
      reason: "Reviewer-owned or reviewer-next PR states route to the reviewer/fixer strategy.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.COPILOT_PR_FOLLOWUP) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the Copilot PR follow-up strategy for the current PR; treat it as the canonical artifact for the issue and do not open a second PR.",
      reason: "Copilot-owned PR states route to the Copilot PR follow-up strategy; an already-open linked PR must stay canonical until reconciled.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.UI_REVIEW) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.UI_REVIEW,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the UI-review route for the current PR: prove the change in the running app from an isolated worktree. Do not write product code; keep any outward review pending/draft; acknowledge destructive migrations before running them.",
      reason: "An explicit UI-review request on a PR target routes to the ui_review strategy — the running-app review sibling of the reviewer/fixer route.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.UX_REFINE) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.UX_REFINE,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the UX-refinement route for the issue: dispatch the persona agents, collect findings and return each owner question as an openQuestions entry. Never claim the issue, write the issue body, create a branch, worktree or PR, or move a board item.",
      reason: "An explicit UX-refinement request on an issue target routes to the read-only ux_refine strategy, part of the grill.",
    });
  }

  if (selectedGate === DEV_LOOP_GATE.REVIEW) {
    return buildResult({
      selectedGate,
      routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
      selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.REVIEW,
      executionMode,
      canonicalState: routableCanonicalState,
      nextAction: "Run the read-only review route for the current PR: one informational review-gate round; never fix, never flip ready-for-review, never move a board item, and never satisfy lifecycle gate evidence.",
      reason: "An explicit plain-review request on a PR target routes to the read-only review strategy.",
    });
  }

  return buildReconcile(
    "The canonical current state does not map cleanly to any first-slice internal strategy.",
    routableCanonicalState,
    executionMode,
  );
}

function buildStatusArtifactIdentity(canonicalState: CanonicalState) {
  return {
    kind: canonicalState.target.kind,
    issue: canonicalState.target.issue,
    pr: canonicalState.target.pr,
    branch: canonicalState.target.branch,
    phase: canonicalState.target.phase,
  };
}

function buildIssueAssignmentConfirmationNextAction(issueNumber: number | null) {
  return `Authorize the next mutation: assign ${COPILOT_ISSUE_ASSIGNEE} to issue #${issueNumber} now?`;
}

function buildAuthoritativeStatusNextAction(routed: RouteResult | null | undefined) {
  return routed?.nextAction ?? "Reconcile the current state before answering status.";
}

function buildStartupResumeBundleReconcile({
  reason,
  canonicalState = null,
  issueLinkageResolution = null,
  artifactState = null,
  loopState = null,
  nextAction = "Stop and reconcile the authoritative startup/resume state before routing or answering status.",
  executionMode = DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF,
  waitSemantics = DEV_LOOP_WAIT_SEMANTICS.DEFAULT,
  waitTimeoutPolicy = null,
  asyncRun = null,
}: ReconcileInput) {
  const result = {
    bundleKind: DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.NEEDS_RECONCILE,
    reason,
    activeArtifact: canonicalState ? buildStatusArtifactIdentity(canonicalState) : null,
    artifactState,
    issueLinkageResolution,
    loopState: loopState ?? "unknown",
    nextAction,
    selectedGate: DEV_LOOP_GATE.FAIL_CLOSED_RECONCILE,
    routeKind: DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
    executionMode,
    waitSemantics,
    waitTimeoutPolicy,
    asyncRun,
    canonicalState,
  };
  return {
    ...result,
    contractTrace: buildContractTrace({
      selectedGate: result.selectedGate,
      routeKind: result.routeKind,
      selectedStrategy: result.selectedStrategy,
      executionMode,
      waitSemantics,
      waitTimeoutPolicy,
      canonicalState,
      reason,
      boundary: {
        boundaryKind: "startup_resume_refresh",
        refreshRequired: true,
        refreshReason: "Startup/resume routing must record the refreshed authoritative state boundary that justified this stop or reconcile decision.",
        ...(loopState !== null ? { loopState } : {}),
        ...(artifactState !== null ? { artifactState } : {}),
        ...(issueLinkageResolution !== null ? { issueLinkageResolution } : {}),
      },
    }),
  };
}

function normalizeIssueLinkageResolutionForBundle(canonicalState: CanonicalState | null, issueLinkageResolution: string | null) {
  if (issueLinkageResolution) {
    return issueLinkageResolution;
  }

  if (canonicalState?.target?.kind !== DEV_LOOP_TARGET_KIND.ISSUE) {
    return DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE;
  }

  return null;
}

function applyInitialCopilotBootstrapRefreshSeam(canonicalState: CanonicalState, issueLinkageResolution: string | null, loopState: string) {
  if (loopState === PRIOR_LINKED_PR_CLOSED_UNMERGED_LOOP_STATE) {
    if (
      canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.ISSUE
      || canonicalState.target.linkedPr !== null
      || issueLinkageResolution !== DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR
      || canonicalState.ownership !== DEV_LOOP_ACTOR.COPILOT
    ) {
      return {
        canonicalState,
        reason:
          "Refreshed `prior_linked_pr_closed_unmerged` state conflicts with authoritative no-open-linked-PR Copilot issue facts; reconcile before routing startup/resume state.",
      };
    }

    return {
      canonicalState,
      reason:
        "Refreshed bootstrap state reports a prior linked PR closed unmerged; reconcile the issue instead of treating it as a healthy bootstrap wait or fresh issue-intake path.",
    };
  }

  if (loopState !== LINKED_PR_READY_FOR_FOLLOWUP_LOOP_STATE) {
    return { canonicalState, reason: null };
  }

  if (canonicalState.target.kind === DEV_LOOP_TARGET_KIND.PR) {
    return { canonicalState, reason: null };
  }

  if (canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.ISSUE) {
    return {
      canonicalState,
      reason:
        "Refreshed `linked_pr_ready_for_followup` state requires a linked PR canonical target; reconcile before routing startup/resume state.",
    };
  }

  if (
    issueLinkageResolution !== DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR
    || canonicalState.target.linkedPr === null
    || canonicalState.ownership !== DEV_LOOP_ACTOR.COPILOT
  ) {
    return {
      canonicalState,
      reason:
        "Refreshed `linked_pr_ready_for_followup` state conflicts with authoritative linked PR follow-up facts; reconcile before routing startup/resume state.",
    };
  }

  return {
    canonicalState: {
      ...canonicalState,
      target: {
        kind: DEV_LOOP_TARGET_KIND.PR,
        issue: canonicalState.target.issue,
        pr: canonicalState.target.linkedPr,
        linkedPr: null,
        branch: null,
        phase: null,
      },
      status: DEV_LOOP_STATUS.ACTIVE,
    },
    reason: null,
  };
}

function isArtifactStateCompatible(canonicalState: CanonicalState, artifactState: string) {
  if (canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.PR) {
    return artifactState === DEV_LOOP_ARTIFACT_STATE.NOT_APPLICABLE;
  }

  if (canonicalState.status === DEV_LOOP_STATUS.DONE) {
    return artifactState === DEV_LOOP_ARTIFACT_STATE.CLOSED || artifactState === DEV_LOOP_ARTIFACT_STATE.MERGED;
  }

  return artifactState === DEV_LOOP_ARTIFACT_STATE.OPEN;
}

function validateIssueLinkageResolution(canonicalState: CanonicalState, issueLinkageResolution: string | null) {
  if (canonicalState.target.kind !== DEV_LOOP_TARGET_KIND.ISSUE) {
    return issueLinkageResolution === null
      || issueLinkageResolution === DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.NOT_APPLICABLE;
  }

  if (canonicalState.target.linkedPr !== null) {
    return issueLinkageResolution === DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_LINKED_PR;
  }

  return issueLinkageResolution === DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR;
}

function synthesizeCanonicalStateFromShorthand(input: Json, intent: string | null): CanonicalState | null {
  if (intent === null) return null;
  const explicitIssue = Number.isInteger(input.issue) && input.issue > 0 ? input.issue : null;
  if (explicitIssue === null) return null;
  const ISSUE_LOCAL_INTENTS = new Set<string>([
    DEV_LOOP_PUBLIC_INTENT.START_ISSUE_LOCALLY,
    DEV_LOOP_PUBLIC_INTENT.START_ISSUE_LOCALLY_THEN_CONTINUE,
  ]);
  if (ISSUE_LOCAL_INTENTS.has(intent)) {
    const phase = `issue-${explicitIssue}`;
    return {
      target: { kind: DEV_LOOP_TARGET_KIND.LOCAL_PHASE, issue: explicitIssue, pr: null, linkedPr: null, branch: null, phase },
      ownership: DEV_LOOP_ACTOR.LOCAL,
      nextActor: DEV_LOOP_ACTOR.LOCAL,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.AUTHORIZED,
    };
  }
  if (intent === DEV_LOOP_PUBLIC_INTENT.START_ON_ISSUE) {
    return {
      target: { kind: DEV_LOOP_TARGET_KIND.ISSUE, issue: explicitIssue, pr: null, linkedPr: null, branch: null, phase: null },
      ownership: DEV_LOOP_ACTOR.COPILOT,
      nextActor: DEV_LOOP_ACTOR.USER,
      status: DEV_LOOP_STATUS.ACTIVE,
      authorization: DEV_LOOP_AUTHORIZATION.NEEDS_CONFIRMATION,
    };
  }
  return null;
}


export function resolveAuthoritativeStartupResumeBundle(input: Json = {}) {
  let canonicalState = normalizeState(input.currentState);
  const intent = normalizeIntent(input.intent);
  const loopState = normalizeOptionalLoopState(input.loopState);
  // The shorthand stands in only for an absent state; a given invalid state reconciles.
  if (input.currentState === undefined) {
    canonicalState = synthesizeCanonicalStateFromShorthand(input, intent);
  }
  const variationMode = enumOrNull(VARIATION_MODE_SET, input.mode);
  const requestedExecutionMode =
    variationMode
    ?? (intent === DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT
      ? DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO
      : DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF);
  if (!canonicalState) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing requires a valid canonical current state.",
      loopState,
      executionMode: requestedExecutionMode,
    });
  }

  if (input.intent !== undefined && intent === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing received an invalid public dev-loop intent.",
      canonicalState,
      loopState,
      executionMode: requestedExecutionMode,
    });
  }

  if (input.mode !== undefined && variationMode === null) {
    return buildStartupResumeBundleReconcile({
      reason: `Authoritative startup/resume routing received an invalid execution mode value; allowed values: ${ALLOWED_MODE_VALUES_TEXT}.`,
      canonicalState,
      loopState,
      executionMode: requestedExecutionMode,
    });
  }

  if (
    intent === DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT
    && variationMode === DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF
  ) {
    return buildStartupResumeBundleReconcile({
      reason: "`mode=bounded_handoff` conflicts with the `auto_continue_current` intent; `auto_continue_current` always uses durable auto execution mode.",
      canonicalState,
      loopState,
      executionMode: DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO,
    });
  }

  const effectiveMode = intent === DEV_LOOP_PUBLIC_INTENT.AUTO_CONTINUE_CURRENT
    ? DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO
    : (variationMode ?? DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF);

  const targetPreference = input.targetPreference !== undefined
    ? enumOrNull(TARGET_PREFERENCE_SET, input.targetPreference)
    : null;

  if (input.targetPreference !== undefined && targetPreference === null) {
    return buildStartupResumeBundleReconcile({
      reason: `Authoritative startup/resume routing received an invalid targetPreference value; allowed values: ${ALLOWED_TARGET_PREFERENCE_VALUES_TEXT}.`,
      canonicalState,
      loopState,
      executionMode: effectiveMode,
    });
  }

  const issueLinkageResolution = enumOrNull(ISSUE_LINKAGE_RESOLUTION_SET, input.issueLinkageResolution);
  const issueReadiness = enumOrNull(ISSUE_READINESS_SET, input.issueReadiness);
  const issueAssignmentState = enumOrNull(ISSUE_ASSIGNMENT_STATE_SET, input.issueAssignmentState);
  const gateReviewEvidence = normalizeGateReviewEvidence(input.gateReviewEvidence);
  const asyncRunProvided = input.asyncRun !== undefined && input.asyncRun !== null;
  const asyncRun = asyncRunProvided ? normalizeAsyncRun(input.asyncRun) : null;
  const retrospectiveCheckpointState = input.retrospectiveCheckpointState !== undefined
    ? normalizeRetrospectiveCheckpointState(input.retrospectiveCheckpointState)
    : null;
  const retrospectiveCheckpointStateProvided =
    input.retrospectiveCheckpointState !== undefined && input.retrospectiveCheckpointState !== null;
  const issueLinkageResolutionProvided = input.issueLinkageResolution !== undefined && input.issueLinkageResolution !== null;
  const normalizedIssueLinkageResolution = normalizeIssueLinkageResolutionForBundle(canonicalState, issueLinkageResolution);
  const issueReadinessProvided = input.issueReadiness !== undefined && input.issueReadiness !== null;
  const issueAssignmentStateProvided = input.issueAssignmentState !== undefined && input.issueAssignmentState !== null;

  if (asyncRunProvided && asyncRun === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing received an invalid async-run registration value.",
      canonicalState,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (issueLinkageResolutionProvided && issueLinkageResolution === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing received an invalid issue↔PR linkage resolution value.",
      canonicalState,
      issueLinkageResolution: null,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (issueReadinessProvided && issueReadiness === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing received an invalid issue readiness value.",
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (issueAssignmentStateProvided && issueAssignmentState === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing received an invalid issue assignment-state value.",
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (retrospectiveCheckpointStateProvided && retrospectiveCheckpointState === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing received an invalid retrospective checkpoint-state value.",
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (loopState === null) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing requires an explicit resolved loop state before routing or answering status.",
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      artifactState: enumOrNull(ARTIFACT_STATE_SET, input.artifactState),
      executionMode: effectiveMode,
      loopState,
    });
  }

  const bootstrapRefresh = applyInitialCopilotBootstrapRefreshSeam(
    canonicalState,
    issueLinkageResolution,
    loopState,
  );
  if (bootstrapRefresh.reason !== null) {
    return buildStartupResumeBundleReconcile({
      reason: bootstrapRefresh.reason,
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      artifactState: enumOrNull(ARTIFACT_STATE_SET, input.artifactState),
      executionMode: effectiveMode,
      loopState,
    });
  }
  const canonicalStateForRouting = bootstrapRefresh.canonicalState;

  if (
    canonicalState.target.kind === DEV_LOOP_TARGET_KIND.ISSUE
    && issueLinkageResolution === null
  ) {
    return buildStartupResumeBundleReconcile({
      reason: "Issue targets require explicit authoritative issue↔PR linkage resolution before routing startup/resume state.",
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (!validateIssueLinkageResolution(canonicalState, issueLinkageResolution)) {
    return buildStartupResumeBundleReconcile({
      reason: "Issue↔PR linkage resolution is incomplete or conflicts with canonical current state; reconcile before routing startup/resume state.",
      canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      executionMode: effectiveMode,
      loopState,
    });
  }

  if (
    canonicalState.target.kind === DEV_LOOP_TARGET_KIND.ISSUE
    && canonicalState.ownership === DEV_LOOP_ACTOR.COPILOT
    && issueLinkageResolution === DEV_LOOP_ISSUE_LINKAGE_RESOLUTION.RESOLVED_NO_OPEN_PR
  ) {
    if (!issueReadinessProvided) {
      return buildStartupResumeBundleReconcile({
        reason: "Copilot-first issue targets require explicit authoritative issue readiness before assignment/routing decisions.",
        canonicalState,
        issueLinkageResolution: normalizedIssueLinkageResolution,
        executionMode: effectiveMode,
        loopState,
      });
    }

    if (!issueAssignmentStateProvided) {
      return buildStartupResumeBundleReconcile({
        reason: "Copilot-first issue targets require explicit authoritative issue assignment state before assignment/routing decisions.",
        canonicalState,
        issueLinkageResolution: normalizedIssueLinkageResolution,
        executionMode: effectiveMode,
        loopState,
      });
    }
  }

  const routed = routeForState(canonicalStateForRouting, {
    executionMode: effectiveMode,
    issueReadiness,
    issueAssignmentState,
    gateReviewEvidence,
    targetPreference,
    uiReviewRequested: intent === DEV_LOOP_PUBLIC_INTENT.REVIEW_PR_UI,
    reviewRequested: intent === DEV_LOOP_PUBLIC_INTENT.REVIEW_PR,
    uxRefineRequested: intent === DEV_LOOP_PUBLIC_INTENT.REFINE_ISSUE_UX,
  });
  if (routed.routeKind === DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE) {
    return buildStartupResumeBundleReconcile({
      reason: routed.reason,
      canonicalState: routed.canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      executionMode: routed.executionMode,
      waitSemantics: routed.waitSemantics,
      loopState,
    });
  }

  const artifactState = enumOrNull(ARTIFACT_STATE_SET, input.artifactState);
  if (!artifactState) {
    return buildStartupResumeBundleReconcile({
      reason: "Authoritative startup/resume routing requires an explicit artifact state (open|closed|merged|not_applicable).",
      canonicalState: routed.canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      artifactState: null,
      executionMode: effectiveMode,
      loopState,
    });
  }

  // `canonicalState!` here and below: routeForState always returns a non-null state, and the retrospective gate keeps it.
  if (!isArtifactStateCompatible(routed.canonicalState!, artifactState)) {
    return buildStartupResumeBundleReconcile({
      reason: "Canonical current state conflicts with the provided artifact state; reconcile before routing startup/resume state.",
      canonicalState: routed.canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      artifactState,
      executionMode: effectiveMode,
      loopState,
    });
  }

  const inspectStateIntent = intent === DEV_LOOP_PUBLIC_INTENT.INSPECT_STATE;
  const routedWithIntentSemantics = inspectStateIntent
    ? {
        ...routed,
        routeKind: DEV_LOOP_ROUTE_KIND.INSPECT,
        nextAction: "Describe the canonical state and the routed internal strategy without changing public entrypoints.",
      }
    : routed;
  const effectiveRouted = applyRetrospectiveCheckpointGate(
    routedWithIntentSemantics,
    retrospectiveCheckpointState,
    retrospectiveCheckpointStateProvided,
  );

  if (effectiveRouted.routeKind === DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE) {
    return buildStartupResumeBundleReconcile({
      reason: effectiveRouted.reason,
      canonicalState: effectiveRouted.canonicalState ?? routed.canonicalState,
      issueLinkageResolution: normalizedIssueLinkageResolution,
      artifactState,
      nextAction: effectiveRouted.nextAction,
      executionMode: effectiveRouted.executionMode,
      waitSemantics: effectiveRouted.waitSemantics,
      waitTimeoutPolicy: effectiveRouted.waitTimeoutPolicy,
      asyncRun,
      loopState,
    });
  }

  if (effectiveRouted.executionMode === DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO) {
    const asyncRunInspectionState = asyncRun?.inspectionState;
    if (
      !asyncRunProvided
      || asyncRun?.kind !== "pi_managed_run"
      || asyncRun.runId === null
      || asyncRun.visible !== true
      || asyncRunInspectionState === "uninspectable"
      || asyncRunInspectionState === "hidden"
      || asyncRunInspectionState === "stale"
    ) {
      return buildStartupResumeBundleReconcile({
        reason: asyncRun?.kind === "detached_process"
          ? "Durable auto startup/resume requires a visible Pi-managed async run; detached local background processes do not satisfy the async-start contract."
          : asyncRunInspectionState === "uninspectable"
            ? "Durable auto startup/resume requires inspectable Pi-managed async evidence; observed run is uninspectable (no child message route registered)."
            : asyncRunInspectionState === "hidden"
              ? "Durable auto startup/resume requires visible Pi-managed async evidence; observed run evidence is hidden."
              : asyncRunInspectionState === "stale"
                ? "Durable auto startup/resume requires fresh Pi-managed async evidence; observed run evidence is stale."
          : "Durable auto startup/resume requires a visible registered Pi-managed async run id before startup can be reported as successful.",
        canonicalState: effectiveRouted.canonicalState,
        issueLinkageResolution: normalizedIssueLinkageResolution,
        artifactState,
        executionMode: effectiveRouted.executionMode,
        waitSemantics: effectiveRouted.waitSemantics,
        waitTimeoutPolicy: effectiveRouted.waitTimeoutPolicy,
        asyncRun,
        loopState,
      });
    }
  }

  return {
    bundleKind: DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND.RESOLVED,
    activeArtifact: buildStatusArtifactIdentity(effectiveRouted.canonicalState!),
    artifactState,
    issueLinkageResolution: normalizedIssueLinkageResolution,
    canonicalState: effectiveRouted.canonicalState,
    loopState,
    routeKind: effectiveRouted.routeKind,
    selectedGate: effectiveRouted.selectedGate,
    selectedStrategy: effectiveRouted.selectedStrategy,
    executionMode: effectiveRouted.executionMode,
    waitSemantics: effectiveRouted.waitSemantics,
    waitTimeoutPolicy: effectiveRouted.waitTimeoutPolicy,
    asyncRun: effectiveRouted.executionMode === DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO ? asyncRun : null,
    issueAssignmentSeam: effectiveRouted.issueAssignmentSeam,
    nextAction: buildAuthoritativeStatusNextAction(effectiveRouted),
    reason: effectiveRouted.reason,
    contractTrace: buildContractTrace({
      selectedGate: effectiveRouted.selectedGate,
      routeKind: effectiveRouted.routeKind,
      selectedStrategy: effectiveRouted.selectedStrategy,
      executionMode: effectiveRouted.executionMode,
      waitSemantics: effectiveRouted.waitSemantics,
      waitTimeoutPolicy: effectiveRouted.waitTimeoutPolicy,
      canonicalState: effectiveRouted.canonicalState,
      reason: effectiveRouted.reason,
      boundary: {
        boundaryKind: "startup_resume_refresh",
        refreshRequired: true,
        refreshReason: "Startup/resume answers record the authoritative refreshed loop state that justified the routed path.",
        loopState,
        artifactState,
        issueLinkageResolution: normalizedIssueLinkageResolution,
      },
    }),
  };
}
