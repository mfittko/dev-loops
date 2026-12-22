import assert from "node:assert/strict";
import { test } from "bun:test";

import { buildDevLoopHandoffEnvelope, validateHandoffEnvelope } from "../src/loop/handoff-envelope.mjs";
import { buildCoordinatorWorkOrder, buildFreshCoordinatorWorkOrder, CoordinatorWorkOrderRefusal } from "../src/loop/coordinator-work-order.mjs";
import { INTERNAL_DEV_LOOP_STRATEGY } from "../src/loop/public-dev-loop-routing-contract.mjs";

const artifact = (kind, fields) => ({ kind, branch: null, phase: null, ...fields });
function envelopeFor(activeArtifact, { repoRoot = "/checkout-a", requiredReads, now, strategy = INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP } = {}) {
  const resolved = { bundle: {
    selectedStrategy: strategy,
    executionMode: "bounded_handoff",
    nextAction: "Follow up on the PR.",
    requiredReads: requiredReads ?? ["skills/docs/b.md", "skills/docs/a.md"],
    activeArtifact,
  } };
  const settings = { workflow: { humanMergeOnly: true } };
  const options = { repoSlug: "o/r", repoRoot, sanctionedCommands: { merge: "scripts/github/merge-pr.mjs", ready: "scripts/github/ready.mjs" } };
  return buildDevLoopHandoffEnvelope(resolved, settings, { currentHeadSha: "a".repeat(40) }, options, now);
}
const issueEnvelope = (opts) => envelopeFor(artifact("issue", { issue: 2483, pr: null, linkedPr: null }), opts);
const prEnvelope = (opts) => envelopeFor(artifact("pr", { pr: 2900, issue: null }), opts);

test("a fresh order names one start identity: an issue, a pull request, a spike path, a plan-file path or an issue-less lightweight text (A8)", () => {
  const fresh = (input) => buildFreshCoordinatorWorkOrder({ repo: "o/r", ...input }).workOrder;
  assert.deepEqual(fresh({ issue: 7, startup: { lightweight: true } }).target, { repo: "o/r", issue: 7 });
  assert.deepEqual(fresh({ pr: 7, startup: { review: true } }).target, { repo: "o/r", pr: 7 });
  const spike = fresh({ startup: { spike: "/w/s.md" } });
  assert.deepEqual({ target: spike.target, startup: spike.startup }, { target: { repo: "o/r" }, startup: { spike: "/w/s.md" } });
  assert.deepEqual(fresh({ startup: { planFile: "/w/p.md", auto: true } }).startup, { planFile: "/w/p.md", auto: true });
  const light = fresh({ startup: { lightweight: true, lightweightText: "fix it" } });
  // sha256("fix it"), first 16 hex
  assert.deepEqual({ target: light.target, startup: light.startup }, { target: { repo: "o/r" }, startup: { lightweight: true, lightweightText: "fix it", lightweightKey: "light-ab0d1307766ce08e" } });
  assert.throws(() => fresh({ startup: { lightweight: true, lightweightText: "fix it", lightweightKey: "light-ab0d1307766ce08e" } }), /refused: lightweightKey/, "the caller cannot supply the key");
});

test("a fresh order refuses a start that loop startup rejects, with a recovery (A8)", () => {
  const refused = (input) => { try { buildFreshCoordinatorWorkOrder({ repo: "o/r", ...input }); } catch (error) { assert.ok(error instanceof CoordinatorWorkOrderRefusal); return error; } return assert.fail(JSON.stringify(input)); };
  for (const input of [
    { issue: 7, pr: 8 }, { issue: 7, startup: { spike: "/s" } }, { pr: 7, startup: { planFile: "/p" } }, { startup: { spike: "/s", planFile: "/p" } },
    { startup: { spike: "/s", lightweight: true } }, { pr: 7, startup: { lightweight: true } }, { startup: { planFile: "/p", lightweight: true } },
    { issue: 7, startup: { review: true } }, { startup: { spike: "/s", uiReview: true } }, { pr: 7, startup: { review: true, uiReview: true } },
    { startup: { lightweight: true } }, { startup: { lightweight: true, lightweightText: "  " } }, { startup: { lightweightText: "t" } },
    { startup: { spike: "/s", lightweightText: "t" } }, { issue: 7, startup: { lightweight: true, lightweightText: "t" } },
    { startup: { spike: "" } }, { startup: { planFile: 5 } }, { startup: { lightweightText: true } }, { startup: { unknown: true } }, {}, { issue: 0 }, { issue: Number.NaN },
  ]) assert.equal(typeof refused(input).recovery, "string", JSON.stringify(input));
});

// C1
test("C1 the order carries the resolver envelope's route, next action, stops, acceptance, reads and commands unchanged", () => {
  const envelope = issueEnvelope();
  const { workOrder } = buildCoordinatorWorkOrder({ envelope });
  for (const key of ["nextAction", "currentGate", "executionMode", "acceptance", "sanctionedCommands", "target", "control", "unitBoundaries"]) {
    assert.deepEqual(workOrder.handoff[key], envelope[key], key);
  }
  assert.deepEqual(workOrder.handoff.stopRules, envelope.stopRules);
  assert.deepEqual(workOrder.handoff.requiredReads, envelope.requiredReads);
  assert.equal(workOrder.role, "coordinator");
});

test("C1 a needs_reconcile envelope keeps its stop-rule order and still validates", () => {
  const envelope = buildDevLoopHandoffEnvelope(
    { bundleKind: "needs_reconcile", selectedStrategy: "none", bundle: { bundleKind: "needs_reconcile", selectedStrategy: null, routeKind: "needs_reconcile", selectedGate: "fail_closed_reconcile", executionMode: "bounded_handoff", nextAction: "Reconcile the canonical state before routing.", requiredReads: [], activeArtifact: artifact("issue", { issue: 2483 }) } },
    { workflow: { humanMergeOnly: true } }, { currentHeadSha: "a".repeat(40) }, { repoSlug: "o/r", repoRoot: "/checkout-a" },
  );
  assert.equal(envelope.stopRules[0], "reconcile");
  const { workOrder } = buildCoordinatorWorkOrder({ envelope });
  assert.deepEqual(workOrder.handoff.stopRules, envelope.stopRules);
  assert.equal(validateHandoffEnvelope(workOrder.handoff).ok, true);
});

test("C1 an issue-less needs_reconcile PR envelope stays refused", () => {
  const envelope = buildDevLoopHandoffEnvelope(
    { bundleKind: "needs_reconcile", selectedStrategy: "none", bundle: { bundleKind: "needs_reconcile", selectedStrategy: null, routeKind: "needs_reconcile", selectedGate: "fail_closed_reconcile", executionMode: "bounded_handoff", nextAction: "Reconcile the canonical state before routing.", requiredReads: [], activeArtifact: artifact("pr", { pr: 2900, issue: null }) } },
    { workflow: { humanMergeOnly: true } }, { currentHeadSha: "a".repeat(40) }, { repoSlug: "o/r", repoRoot: "/checkout-a" },
  );
  assert.throws(() => buildCoordinatorWorkOrder({ envelope }), CoordinatorWorkOrderRefusal);
});

test("C1 a free-form brief, appended instructions, payload JSON or summary file is refused", () => {
  const envelope = issueEnvelope();
  for (const extra of [{ brief: "do X" }, { instructions: "also Y" }, { payload: {} }, { summaryFile: "s.md" }, { overrides: { mergeAuthorized: true } }]) {
    assert.throws(() => buildCoordinatorWorkOrder({ envelope, ...extra }), CoordinatorWorkOrderRefusal, Object.keys(extra)[0]);
  }
});

test("C1 an envelope with overrides, or a missing or malformed envelope, emits no order", () => {
  const withOverrides = buildDevLoopHandoffEnvelope(
    { bundle: { selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP, executionMode: "bounded_handoff", nextAction: "n", requiredReads: [], activeArtifact: artifact("pr", { pr: 5 }) } },
    {}, {}, { repoSlug: "o/r", overrides: { mergeAuthorized: true } },
  );
  assert.throws(() => buildCoordinatorWorkOrder({ envelope: withOverrides }), /overrides/);
  assert.throws(() => buildCoordinatorWorkOrder({}), CoordinatorWorkOrderRefusal);
  assert.throws(() => buildCoordinatorWorkOrder({ envelope: { target: {} } }), CoordinatorWorkOrderRefusal);
});

// C2
test("C2 permuted set ordering, two checkout roots and different collection times give one digest", () => {
  const withGate = (envelope, gateConfig) => ({ ...envelope, gateConfig });
  const a = buildCoordinatorWorkOrder({
    envelope: withGate(issueEnvelope({ repoRoot: "/checkout-a", now: new Date(1) }), { angles: ["x", "y"], excludeAngles: ["p", "q"], blockCleanOnFindingSeverities: ["high", "medium"], requireCi: true }),
  });
  const b = buildCoordinatorWorkOrder({
    envelope: withGate(issueEnvelope({ repoRoot: "/elsewhere/checkout-b", now: new Date(2) }), { angles: ["y", "x"], excludeAngles: ["q", "p"], blockCleanOnFindingSeverities: ["medium", "high"], requireCi: true }),
  });
  assert.notEqual(a.workOrder.handoff.cwd, b.workOrder.handoff.cwd);
  assert.equal(a.workOrderDigest, b.workOrderDigest);
  assert.match(a.workOrderDigest, /^sha256:[0-9a-f]{64}$/);
});

test("C2 changing a semantic input changes the digest", () => {
  const base = buildCoordinatorWorkOrder({ envelope: issueEnvelope() }).workOrderDigest;
  assert.notEqual(buildCoordinatorWorkOrder({ envelope: issueEnvelope({ requiredReads: ["skills/docs/c.md"] }) }).workOrderDigest, base);
  assert.notEqual(buildCoordinatorWorkOrder({ envelope: issueEnvelope({ requiredReads: ["skills/docs/a.md", "skills/docs/b.md"] }) }).workOrderDigest, base);
  for (const bad of [["/checkout/skills/docs/a.md"], ["skills/docs/a.md", "/checkout/skills/docs/b.md"]]) {
    assert.throws(() => buildCoordinatorWorkOrder({ envelope: issueEnvelope({ requiredReads: bad }) }), CoordinatorWorkOrderRefusal, bad.join());
  }
});

// C19
test("C19 a lightweight unit without an issue still builds", () => {
  assert.doesNotThrow(() => buildCoordinatorWorkOrder({ envelope: { ...prEnvelope(), specSource: "pr_body" } }));
});

test("C19 a stateless review route for an issue-less PR builds", () => {
  const envelope = prEnvelope({ strategy: INTERNAL_DEV_LOOP_STRATEGY.REVIEW });
  assert.equal(envelope.unitBoundaries, undefined);
  assert.equal(buildCoordinatorWorkOrder({ envelope }).workOrder.role, "coordinator");
});

test("C19 a non-lightweight PR target without an issue is refused with a recovery", () => {
  assert.throws(() => buildCoordinatorWorkOrder({ envelope: prEnvelope() }), (e) => e instanceof CoordinatorWorkOrderRefusal && /link a closing issue or a lone `Refs #N \[slice: <id>\]` line.*`loop startup` again/.test(e.recovery));
});

test("C19 the order names no file allowlist and refuses an allowedFiles input", () => {
  const { workOrder } = buildCoordinatorWorkOrder({ envelope: issueEnvelope() });
  assert.equal("allowedFiles" in workOrder, false);
  assert.throws(() => buildCoordinatorWorkOrder({ envelope: issueEnvelope(), allowedFiles: ["src/a.mjs"] }), /accepts only envelope \(plus/);
});

test("C19 a target with neither issue nor pr is refused", () => {
  const envelope = issueEnvelope();
  const target = { ...envelope.target };
  delete target.issue;
  delete target.pr;
  assert.throws(() => buildCoordinatorWorkOrder({ envelope: { ...envelope, target } }), CoordinatorWorkOrderRefusal);
});

test("C1 missing input refuses with CoordinatorWorkOrderRefusal, not a TypeError", () => {
  for (const bad of [undefined, null]) assert.throws(() => buildCoordinatorWorkOrder(bad), CoordinatorWorkOrderRefusal);
});


// C9
test("C9 the handoff carries the envelope's route and next action unchanged and still validates", () => {
  const envelope = issueEnvelope();
  const { workOrder } = buildCoordinatorWorkOrder({ envelope });
  for (const key of ["strategy", "routeKind", "selectedStrategy", "nextAction", "executionMode"]) {
    assert.deepEqual(workOrder.handoff[key], envelope[key], key);
  }
  assert.equal(workOrder.handoff.nextAction, "Follow up on the PR.");
  assert.equal(validateHandoffEnvelope({ ...workOrder.handoff, gateState: envelope.gateState }).ok, true);
});
