// Golden regression net: pins evaluateConductorRouting over the full input product.
// The fixture rows cover (copilotState, reviewerState, ownershipState) for a valid
// target; target shape, requiresLocalIsolation and sourceMode follow the contract's
// passthrough and fail-closed rules. The product test does not compare the free-text
// reason; the last case pins it, with the exported constants and malformed targets.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

import {
  ENTRYPOINT,
  evaluateConductorRouting,
  LOOP_FAMILY,
  ROUTING_OUTCOME,
  SOURCE_MODE,
  STOP_REASON,
} from "../src/loop/conductor-routing.mjs";
import { ABSENT, buildInputs, dims } from "./helpers/conductor-routing-inputs.mjs";

const golden = JSON.parse(
  readFileSync(new URL("./fixtures/conductor-routing-golden.json", import.meta.url), "utf8"),
);
const rowKey = (c, r, o) => JSON.stringify([c, r, o]);
const rows = new Map(golden.map((row) => [rowKey(row.copilotState, row.reviewerState, row.ownershipState), row]));

function validTarget(target) {
  if (!target || typeof target !== "object") return null;
  const { repo, pr } = target;
  if (typeof repo !== "string" || repo.trim().length === 0) return null;
  if (!Number.isInteger(pr) || pr <= 0) return null;
  return { repo: repo.trim().toLowerCase(), pr };
}

function partialTarget(target) {
  if (!target || typeof target !== "object") return null;
  const repo = typeof target.repo === "string" && target.repo.trim().length > 0 ? target.repo.trim().toLowerCase() : null;
  const pr = Number.isInteger(target.pr) && target.pr > 0 ? target.pr : null;
  return { repo, pr };
}

function expectedFor(input) {
  const target = validTarget(input.target);
  const confidence = ["authoritative", "snapshot"].includes(input.sourceMode) ? input.sourceMode : "local";
  const requiresLocalIsolation = input.requiresLocalIsolation ?? false;
  const common = { requiresLocalIsolation, confidence };
  if (!target) {
    return {
      routingOutcome: "needs_reconcile", outerAction: "stop", stopReason: "unknown_state",
      handoffEnvelope: { targetIdentity: partialTarget(input.target), loopFamily: null, entrypoint: null, requiredArgs: {}, ...common },
    };
  }
  const row = rows.get(rowKey(input.copilotState, input.reviewerState, input.ownershipState ?? null));
  assert.ok(row, `no golden row for ${JSON.stringify(input)}`);
  return {
    routingOutcome: row.routingOutcome, outerAction: row.outerAction, stopReason: row.stopReason,
    handoffEnvelope: {
      targetIdentity: target, loopFamily: row.loopFamily, entrypoint: row.entrypoint,
      requiredArgs: row.requiredArgs === "empty" ? {} : { ...target }, ...common,
    },
  };
}

function comparable(r) {
  const { reason: _reason, ...envelope } = r.handoffEnvelope;
  return { ...r, handoffEnvelope: envelope };
}

test("golden fixture covers every (copilotState, reviewerState, ownershipState) combination once", () => {
  const expected = dims.copilotState.length * dims.reviewerState.length * dims.ownershipState.length;
  assert.equal(golden.length, expected);
  assert.equal(rows.size, expected);
  assert.ok(dims.ownershipState.includes(ABSENT));
});

test("golden: evaluator matches the pinned table over the full input product", () => {
  const inputs = buildInputs();
  assert.equal(inputs.length, 27648);
  for (const input of inputs) {
    assert.deepEqual(comparable(evaluateConductorRouting(input)), expectedFor(input), JSON.stringify(input));
  }
});

test("golden: exported constants, reason text per rule, malformed target identity and the isolation default", () => {
  assert.deepEqual({ ROUTING_OUTCOME, LOOP_FAMILY, SOURCE_MODE, ENTRYPOINT, STOP_REASON }, {
    ROUTING_OUTCOME: {
      CONTINUE_CURRENT_WAIT: "continue_current_wait",
      HANDOFF_TO_COPILOT_LOOP: "handoff_to_copilot_loop",
      HANDOFF_TO_REVIEWER_LOOP: "handoff_to_reviewer_loop",
      STAY_WITH_CURRENT_LIVE_OWNER: "stay_with_current_live_owner",
      STOP_NEEDS_HUMAN: "stop_needs_human",
      DONE_TERMINAL: "done_terminal",
      NEEDS_RECONCILE: "needs_reconcile",
    },
    LOOP_FAMILY: { COPILOT_LOOP: "copilot_loop", REVIEWER_LOOP: "reviewer_loop", OUTER_LOOP: "outer_loop", NONE: null },
    SOURCE_MODE: { AUTHORITATIVE: "authoritative", LOCAL: "local", SNAPSHOT: "snapshot" },
    ENTRYPOINT: {
      COPILOT_PR_HANDOFF: "copilot_pr_handoff",
      REVIEWER_LOOP_HANDLER: "reviewer_loop_handler",
      OUTER_LOOP_WAIT: "outer_loop_wait",
      NONE: null,
    },
    STOP_REASON: {
      PR_NOT_READY: "pr_not_ready",
      COPILOT_BLOCKED: "copilot_blocked",
      REVIEWER_BLOCKED: "reviewer_blocked",
      REVIEW_UNAVAILABLE: "review_unavailable",
      OWNERSHIP_CONFLICT: "ownership_conflict",
      UNKNOWN_STATE: "unknown_state",
    },
  });

  const target = { repo: "Acme/Widgets", pr: 42 };
  const route = (copilotState, reviewerState, ownershipState) =>
    evaluateConductorRouting({ target, copilotState, reviewerState, ownershipState, unknownField: "noise" }).handoffEnvelope;
  const idle = "waiting_for_review_request";
  const live = (c, r) => `A live owner is already active for this scope; no new handoff issued: copilot_state=${c}, reviewer_state=${r}`;
  const wait = (c, r) => `Outer-loop wait state: copilot_state=${c}, reviewer_state=${r}`;
  // one row per statechart rule, in rule order after the target pre-check; the first has an empty and a missing state
  const reasons = [
    ["", idle, null, "Copilot state is missing or empty; cannot route without family-local state"],
    [undefined, idle, null, "Copilot state is missing or empty; cannot route without family-local state"],
    ["pr_draft", "", null, "Reviewer state is missing or empty; cannot route without family-local state"],
    ["pr_draft", idle, "duplicate_local_owners", "Ownership state indicates duplicate local owners; reconcile ownership before routing"],
    ["done", idle, null, "PR is merged or closed; conductor loop is complete"],
    ["no_pr", idle, null, "No open PR exists for this scope; cannot route"],
    ["review_request_unavailable", idle, null, "Copilot review request returned unavailable; human intervention required"],
    ["blocked_needs_user_decision", idle, null, "Copilot loop is blocked and requires human decision"],
    ["pr_draft", "blocked_needs_user_decision", null, "Reviewer loop is blocked and requires human decision"],
    ["pr_draft", idle, "live_owner", live("pr_draft", idle)],
    ["pr_draft", idle, null, "PR is in draft state; copilot loop required: copilot_state=pr_draft"],
    ["waiting_for_copilot_review", idle, null, wait("waiting_for_copilot_review", idle)],
    ["pr_ready_no_feedback", "review_requested", "live_owner", live("pr_ready_no_feedback", "review_requested")],
    ["pr_ready_no_feedback", "review_requested", null, "Reviewer loop requires action: reviewer_state=review_requested"],
    ["unresolved_feedback_present", idle, "live_owner", live("unresolved_feedback_present", idle)],
    ["unresolved_feedback_present", idle, null, "Copilot loop requires action: copilot_state=unresolved_feedback_present"],
    ["waiting_for_ci", idle, null, wait("waiting_for_ci", idle)],
    ["ready_to_rerequest_review", idle, "live_owner", live("ready_to_rerequest_review", idle)],
    ["ready_to_rerequest_review", idle, null, "Copilot loop requires action: copilot_state=ready_to_rerequest_review"],
    ["round_cap_reached", idle, null, "Copilot loop is blocked and requires human decision"],
    ["unknown_x", "unknown_y", null, "Unrecognized combined state: copilot_state=unknown_x, reviewer_state=unknown_y"],
  ];
  for (const [copilotState, reviewerState, ownershipState, reason] of reasons) {
    const envelope = route(copilotState, reviewerState, ownershipState);
    assert.equal(envelope.reason, reason);
    assert.equal(envelope.requiresLocalIsolation, false);
  }

  const malformed = [
    [null, null],
    [{ pr: 42 }, { repo: null, pr: 42 }],
    [{ repo: "  ", pr: 42 }, { repo: null, pr: 42 }],
    [{ repo: "Acme/Widgets", pr: 0 }, { repo: "acme/widgets", pr: null }],
    [{ repo: "Acme/Widgets", pr: "42" }, { repo: "acme/widgets", pr: null }],
  ];
  for (const [bad, targetIdentity] of malformed) {
    const envelope = evaluateConductorRouting({ target: bad, copilotState: "pr_draft", reviewerState: idle }).handoffEnvelope;
    assert.deepEqual(envelope.targetIdentity, targetIdentity);
    assert.equal(envelope.reason, "Target identity is missing or malformed; cannot route without a resolved target");
  }
});
