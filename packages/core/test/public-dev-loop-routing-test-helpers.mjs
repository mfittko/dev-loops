import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";

import {
  RETROSPECTIVE_CHECKPOINT_STATE,
} from "../src/loop/retrospective-checkpoint.mts";

import {
  DEV_LOOP_ACTOR,
  DEV_LOOP_AUTHORIZATION,
  DEV_LOOP_ARTIFACT_STATE,
  DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION,
  DEV_LOOP_GATE,
  DEV_LOOP_PUBLIC_INTENT,
  DEV_LOOP_EXECUTION_MODE,
  DEV_LOOP_ISSUE_ASSIGNMENT_SEAM,
  DEV_LOOP_ISSUE_ASSIGNMENT_STATE,
  DEV_LOOP_ISSUE_READINESS,
  DEV_LOOP_ROUTE_KIND,
  DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND,
  DEV_LOOP_WAIT_SEMANTICS,
  DEV_LOOP_ISSUE_LINKAGE_RESOLUTION,
  DEV_LOOP_STATUS,
  DEV_LOOP_TARGET_KIND,
  DEV_LOOP_TARGET_PREFERENCE,
  DEV_LOOP_VARIATION_PARAMETER_CONTRACT,
  INTERNAL_DEV_LOOP_STRATEGY,
  PUBLIC_DEV_LOOP_GATE_CONTRACT,
  PUBLIC_DEV_LOOP_ENTRYPOINT,
  resolveAuthoritativeStartupResumeBundle,
} from "../src/loop/public-dev-loop-routing.mts";
import {
  EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY,
  PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY,
} from "../src/loop/timeout-policy.mts";

const publicContractUrl = new URL("../../../skills/docs/public-dev-loop-contract.md", import.meta.url);

function buildCleanPreApprovalGateEvidence(currentHeadSha = "abc1234") {
  return {
    currentHeadSha,
    preApprovalGate: {
      visible: true,
      headSha: currentHeadSha,
      verdict: "clean",
    },
  };
}

function buildVisibleAsyncRun(runId = "run-123") {
  return {
    kind: "pi_managed_run",
    runId,
    visible: true,
  };
}

// The startup command's bundle for a routing case, with the authoritative facts its state implies.
function resolveBundle(input) {
  const state = input.currentState;
  const kind = state?.target?.kind;
  const linkedPr = state?.target?.linkedPr;
  const localIntent = input.intent?.startsWith("start_issue_locally");
  return resolveAuthoritativeStartupResumeBundle({
    artifactState: kind === "pr" || linkedPr ? (state.status === "done" ? "merged" : "open") : "not_applicable",
    issueLinkageResolution: kind === "issue" || (!state && !localIntent)
      ? (linkedPr ? "resolved_linked_pr" : "resolved_no_open_pr")
      : undefined,
    issueReadiness: "ready",
    issueAssignmentState: "unassigned",
    loopState: "active",
    asyncRun: buildVisibleAsyncRun(),
    ...input,
  });
}

export {
  assert,
  resolveBundle,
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
};
