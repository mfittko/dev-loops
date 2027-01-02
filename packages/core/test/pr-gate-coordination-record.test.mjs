// The recorded results of the gate decision over a generated input product. A change of an action, a reason,
// a remedy text or an action list (order included) for any input fails here.
// Before you change RECORDED, compare the old and the new code's results for each input of inputs(), and name
// every changed field in the PR description.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";

import { renderCliText } from "../src/loop/cli-command.mts";
import { STATE } from "../src/loop/copilot-loop-state.mts";
import { CLAUDE_HARNESS_MARKER } from "../src/loop/run-context.mjs";
import { applyFormalRequestGuard, applyStaleBase, evaluatePrGateCoordination } from "../src/loop/pr-gate-coordination.mts";

const INPUTS = 120_000;
// A fixed input outside DOMAINS, so the generated inputs do not depend on it.
const UI_E2E_POLICY = { pages: ["docs/articles/*.html", "docs/articles/assets/simulator-model.mjs"], checks: ["article-smoke"] };
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

const comment = (verdict, headSha = HEAD, extra = {}) => ({ visible: true, headSha, verdict, findingsSummary: "s", nextAction: "n", contractComplete: true, ...extra });
const GATE_COMMENTS = [null, comment("clean"), comment("clean", OLD), comment("findings_present"), comment("blocked"), comment("findings_present", OLD)];
const GATE_MARKERS = [null, comment("clean"), comment("findings_present"), comment("blocked"), comment("clean", OLD), comment("findings_present", OLD), comment("clean", HEAD, { carriedFrom: OLD }), comment("clean", HEAD, { convergedFromHeadSha: OLD }), comment("clean", HEAD, { contractComplete: false })];
const actList = (extra) => ({ headSha: HEAD, openActCount: 2, ...extra });

// Each fact and its values. The first value is the neutral one, which the generator picks more often.
const DOMAINS = {
  repo: ["o/r", null, "not a repo"],
  pr: [7, null],
  currentHeadSha: [HEAD, null, "abc123"],
  lifecycleState: [...Object.values(STATE), "", "unmapped"],
  loopDisposition: [null, "pending"],
  prDraft: [false, true],
  prClosed: [false, true],
  prMerged: [false, true],
  prTitle: ["feat: x", "WIP: feat: x", "DO NOT MERGE", "WIP: --x"],
  reviewMode: [null, "internal_only"],
  mergeStateStatus: ["CLEAN", null, "BEHIND", "DIRTY", "CONFLICTING"],
  mergeable: ["MERGEABLE", null, "UNKNOWN", "CONFLICTING"],
  conflictFiles: [[], ["a.txt"]],
  ciStatus: ["success", "failure", "pending", "none", "crediblyGreen"],
  draftGateRequireCi: [true, false],
  preApprovalRequireCi: [true, false],
  maxCopilotRounds: [5, 0, 2, null],
  copilotReviewRoundCount: [1, 0, 2, 5],
  copilotReviewRequestStatus: ["none", "requested", "already-requested", "unavailable"],
  copilotReviewOnCurrentHead: [true, false, null],
  copilotConvergenceOk: [false, true],
  copilotPriorHeadBodyFeedbackUnresolved: [false, true, null],
  copilotRequestNotObservable: [false, true],
  sameHeadCleanConverged: [false, true],
  postConvergenceReviewSuppressed: [false, true],
  postConvergenceSignificantChange: [false, true],
  unresolvedThreadCount: [0, 2, null],
  unresolvedGateThreadCount: [0, 2, -1, null],
  unresolvedUndeferredGateThreadCount: [null, 0, 1],
  staleGateRoundThreadsOnly: [false, true],
  operatorClosedGateThreadsOnly: [false, true],
  hasPriorPreApprovalCodeActThreads: [false, true],
  draftGate: GATE_COMMENTS,
  draftGateMarker: GATE_MARKERS,
  preApprovalGate: GATE_COMMENTS,
  preApprovalGateMarker: GATE_MARKERS,
  gateFullInvalidated: [null, ["draft_gate"], ["pre_approval_gate"]],
  changedFiles: [[], ["docs/articles/x.html"], ["docs/articles/assets/simulator-model.mjs"]],
  uiE2ePassed: [true, false, null],
  designerReviewEvidence: [null, [{ artifact: "docs/articles/x.html", outcome: "ui_review_satisfied" }]],
  designerReviewExempt: [true, false],
  refinementArtifact: [null, { status: "present", linkedIssue: 3 }, { status: "missing", linkedIssue: 3 }, { status: "missing" }],
  adrTripwire: [null, { outcome: "pass" }, { outcome: "block" }, { outcome: "unknown" }],
  sizeBudget: [null, { outcome: "pass" }, { outcome: "block", wholeLogicLoc: 900, reasons: ["r"] }, { outcome: "unknown" }],
  capBrakes: [
    null,
    { gate: "draft_gate", round: 1, cap: 3, items: [] },
    { gate: "draft_gate", round: 4, cap: 3, items: ["f1 a"] },
    { gate: "draft_gate", round: 6, cap: 3, items: ["f1 a"] },
    { gate: "pre_approval_gate", round: 6, cap: 3, items: ["f1 a", "f2 b"] },
    { gate: "draft_gate", round: 7, cap: 3, items: ["f1 a"], operatorCleared: true },
    { gate: "draft_gate", round: 1, cap: 3, items: [], wholeLogicLoc: 900, forecastWloc: 100 },
    { gate: "pre_approval_gate", round: 1, cap: 3, items: [], forecastWloc: 100, growthReadError: "boom" },
  ],
  draftOpenActList: [
    null,
    actList(),
    actList({ bodyOnly: true }),
    actList({ blockers: [{ item: "f1 a", reason: "new_act" }] }),
    actList({ blockers: [{ item: "f1 a", reason: "security" }] }),
    actList({ operatorCleared: true }),
    actList({ headSha: OLD, carriedToHead: HEAD }),
    actList({ headSha: OLD, carriedToHead: HEAD, bodyOnly: true }),
    actList({ openActCount: 0, deferredAll: true }),
    actList({ openActCount: 0, deferredAll: true, operatorClosed: true }),
  ],
  draftRoundRefused: [false, true, null],
  draftFocusSpent: [false, true],
  draftRefusedItems: [[], ["f1"]],
  preApprovalRefusal: [null, { spent: false, items: ["f1"] }, { spent: true, items: [] }],
  roundGrant: [null, { round: 6, keyProblem: null }, { round: 7, keyProblem: "no key" }],
  bodyOnlyRetire: [false, true],
  lowOnlyExit: [null, { headSha: OLD, fixedHeadSha: HEAD }, { headSha: OLD, fixedHeadSha: HEAD, operatorFocus: true }],
  operatorFocus: [false, true],
};

// mulberry32: a fixed seed gives the same inputs on every run.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CLEAN_DRAFT = { draftGate: comment("clean"), draftGateMarker: comment("clean") };

// Full products for narrow routes that random inputs rarely reach: the round-cap grant, the open gate thread on a draft and a PR with both gates clean.
const PRODUCTS = [
  [{ ...CLEAN_DRAFT, lifecycleState: "round_cap_reached", copilotReviewRoundCount: 5, maxCopilotRounds: 5 }, ["preApprovalGateMarker", "copilotConvergenceOk", "copilotReviewOnCurrentHead", "copilotPriorHeadBodyFeedbackUnresolved", "ciStatus", "preApprovalRequireCi", "unresolvedThreadCount", "staleGateRoundThreadsOnly", "operatorClosedGateThreadsOnly"]],
  [{ prDraft: true }, ["draftGate", "draftGateMarker", "unresolvedGateThreadCount", "hasPriorPreApprovalCodeActThreads", "operatorFocus", "ciStatus"]],
  [{ ...CLEAN_DRAFT, preApprovalGate: comment("clean"), preApprovalGateMarker: comment("clean") }, ["lifecycleState", "reviewMode", "unresolvedThreadCount", "unresolvedGateThreadCount", "ciStatus"]],
];

function* inputs() {
  const next = random(4625);
  const keys = Object.keys(DOMAINS);
  const neutralInput = Object.fromEntries(keys.map((key) => [key, DOMAINS[key][0]]));
  for (const [fixed, axes] of PRODUCTS) {
    const product = axes.reduce((rows, key) => rows.flatMap((row) => DOMAINS[key].map((value) => ({ ...row, [key]: value }))), [{ ...neutralInput, ...fixed }]);
    yield* product;
  }
  for (let i = 0; i < INPUTS; i += 1) {
    // Half of the inputs stay close to neutral, so that they reach the late branches.
    const neutral = i % 2 === 0 ? 0.6 : 0.92;
    const input = {};
    for (const key of keys) {
      const values = DOMAINS[key];
      input[key] = next() < neutral ? values[0] : values[Math.floor(next() * values.length)];
    }
    // lifecycleState has no neutral value.
    input.lifecycleState = DOMAINS.lifecycleState[Math.floor(next() * DOMAINS.lifecycleState.length)];
    yield input;
  }
}

// Each remedy kind, found by the first line of its summary. The last entry is the refusal that has a recovery and no agentRemedy.
const REMEDY_KINDS = {
  closeDraftThreads: "Repost the clean draft_gate",
  closePreApprovalThreads: "Repost the clean pre_approval_gate",
  fixCi: "Read the red head's checks",
  waitCi: "Wait for the head checks",
  titleMarker: "Remove the merge-blocking marker",
  fetchRefs: "Fetch the base and head refs",
  actListFixer: "Emit the fixer work order",
  verifyPreApprovalActs: "Plan the scoped pre-approval",
  closeConvergedThreads: "Close the remaining gate threads",
  postLowOnly: "Post the low-only converged",
  postDeferredDraft: "Post the clean draft_gate verdict",
  postBodyOnly: "Edit the PR body through",
  convertToDraft: "Convert the PR to draft",
  postDeferredPreApproval: "Post the clean pre_approval_gate verdict",
  roundRefusal: null,
};

// The text that the detector prints for a result under Claude Code: it renders these four keys of the result and of its agentRemedy.
function printed(result) {
  return [result, result.agentRemedy].flatMap((holder) => ["command", "summary", "recovery", "reason"]
    .map((key) => (typeof holder?.[key] === "string" ? renderCliText(holder[key], { env: { [CLAUDE_HARNESS_MARKER]: "1" } }) : null)));
}

function record() {
  const digest = createHash("sha256");
  const printedByKind = {};
  const lists = new Set();
  const actions = new Set();
  const remedies = new Set();
  let count = 0;
  for (const input of inputs()) {
    count += 1;
    const result = evaluatePrGateCoordination({ ...input, uiE2ePolicy: UI_E2E_POLICY });
    const guarded = applyFormalRequestGuard(result, { copilotReviewRequestStatus: "none", copilotReviewRoundCount: 0, maxCopilotRounds: 5 });
    const stale = applyStaleBase(result, { freshness: { ok: false, error: "base_stale_integrate_first", remedy: "merge" }, base: "main", currentHeadSha: HEAD });
    for (const r of [result, guarded, stale]) {
      lists.add(r.forbiddenActions.join(" "));
      actions.add(r.nextAction);
      digest.update(JSON.stringify([r.lifecycleState, r.loopDisposition, r.gateBoundary, r.nextAction, r.reason, r.agentRemedy, r.blockedOn, r.recovery, r.allowedNextActions, r.forbiddenActions]));
    }
    if (result.agentRemedy) remedies.add(result.agentRemedy.summary);
    for (const [kind, start] of Object.entries(REMEDY_KINDS)) {
      if (kind in printedByKind) continue;
      if (start === null ? result.recovery && !result.agentRemedy : result.agentRemedy?.summary.startsWith(start)) {
        printedByKind[kind] = createHash("sha256").update(JSON.stringify(printed(result))).digest("hex").slice(0, 16);
      }
    }
  }
  return { inputs: count, digest: digest.digest("hex"), actions: actions.size, forbiddenLists: lists.size, remedyKinds: remedies.size, printedByKind };
}

const RECORDED = {
  inputs: 145920,
  digest: "c1668e8f0d807e7d72cd63d792b479b24511134f747529df086c32f62d86010a",
  actions: 17,
  forbiddenLists: 36,
  remedyKinds: 16,
  printedByKind: {
    actListFixer: "d48a4193bd7f3f1f",
    closeConvergedThreads: "f8dc22589e0ba63f",
    closeDraftThreads: "b96061a6d8f5c77f",
    closePreApprovalThreads: "9049748b96159a2d",
    convertToDraft: "527f54e092df5401",
    fetchRefs: "1d7443dc23ab4246",
    fixCi: "b860ef712fcded8b",
    postBodyOnly: "b76f6bcef3ef66b0",
    postDeferredDraft: "53f9070ece01c7cb",
    postDeferredPreApproval: "41a61781ddb56249",
    postLowOnly: "c1f2e695bf8da43f",
    roundRefusal: "4218e49f23094d8f",
    titleMarker: "a04730c4dd48c21b",
    verifyPreApprovalActs: "0c9c31e7594f3242",
    waitCi: "a689e4ecd42e29bc",
  },
};

test("the gate decision gives the recorded result for each generated input", () => {
  assert.deepEqual(record(), RECORDED);
}, 60_000);
