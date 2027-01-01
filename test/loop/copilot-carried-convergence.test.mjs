// Carried convergence and the Copilot body-disposition record.
//
// One fixture table drives BOTH request-copilot-review.mjs and
// detect-pr-gate-coordination-state.mjs, so the test proves the two agree on
// every head: the request tool never re-requests on a head the detector
// reports as carried, and the detector never reports carried on a head where
// the request tool would re-request.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { buildLogPath } from "../../scripts/github/_gate-artifact-paths.mts";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it, test } from "bun:test";
import { makeGhMock as makeGhMockRaw, runIdFreeEnv, trustGhEntries, useGhBridge } from "../_helpers.mjs";

// Gate-formatted fixture comments need a maintainer identity (ADR 0248).
const makeGhMock = (entries, options) => makeGhMockRaw(trustGhEntries(entries), options);
import { performCopilotReviewRequest } from "../../scripts/github/request-copilot-review.mts";
import { resolveDraftGateResetMs } from "../../scripts/github/_round-ledger.mts";
import { mergePr } from "../../scripts/github/merge-pr.mts";
import { detectPrGateCoordinationState, loadPrGateCoordinationContext } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { runHandoff } from "../../scripts/loop/copilot-pr-handoff.mts";
import { autoDetectSnapshot } from "../../scripts/loop/_copilot-loop-snapshot.mts";
import { buildCoordinationEvaluatorInput } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import {
  isTrustedDispositionAuthor,
  parseCopilotBodyDispositionMarker,
  resolveCopilotBodyDisposition,
  resolveLatestCopilotReview,
} from "../../scripts/github/_copilot-body-disposition.mts";
import { decideDeltaFiles, readCompare, hasCurrentHeadCopilotReview, isBelowCopilotRoundCap, resolveCarriedConvergence, resolvePostConvergenceReviewSuppressed } from "../../scripts/loop/_copilot-convergence-carry.mts";
import { writeSuppressionMarker } from "../../scripts/loop/_post-convergence-review-suppression.mts";
import { summarizeCopilotReviews } from "@dev-loops/core/github/copilot-helpers";
import { interpretLoopState } from "@dev-loops/core/loop/copilot-loop-state";
import { evaluatePrGateCoordination, PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/pr-gate-coordination";
import { resolveGateConfig } from "@dev-loops/core/config";
import { ciReadStub } from "../github/_replaced-run-fixture.mjs";

const REPO = "owner/repo";
const PR = 17;
const PRIOR = "a".repeat(40);
const HEAD = "b".repeat(40);
const FIX = "c".repeat(40);
const COPILOT = "copilot-pull-request-reviewer[bot]";
const YELLOW = "### 🟡 Changes recommended\n\nActionable feedback in the body.";
const DOCS_DELTA = { status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }] };
const CODE_DELTA = { status: "ahead", files: [{ filename: "scripts/loop/foo.mjs", status: "modified" }] };
// Large enough for the round-cap significant-change check.
const SIGNIFICANT_CODE_DELTA = { status: "ahead", files: [{ filename: "scripts/loop/foo.mjs", status: "modified", changes: 40 }] };

let capRoot = null;
// Round cap 5: multi-round scenarios stay below the cap.
let wideRoot = null;
let checkpointDir = null;
beforeAll(async () => {
  capRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-carried-convergence-"));
  wideRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-carried-convergence-wide-"));
  const devloops = await readFile(path.resolve(".devloops"), "utf8");
  await writeFile(path.join(capRoot, ".devloops"), devloops.replace(/maxCopilotRounds: *\d+/, "maxCopilotRounds: 2"), "utf8");
  await writeFile(path.join(wideRoot, ".devloops"), devloops.replace(/maxCopilotRounds: *\d+/, "maxCopilotRounds: 5"), "utf8");
  checkpointDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-carried-convergence-markers-"));
});
afterAll(async () => {
  await rm(capRoot, { recursive: true, force: true });
  await rm(wideRoot, { recursive: true, force: true });
  await rm(checkpointDir, { recursive: true, force: true });
});

const line = (value) => `${JSON.stringify(value)}\n`;

// `reviewId` attributes the thread to the review that opened it (the root
// comment's pullRequestReview); null leaves it unattributed.
function thread({ id = "thread-1", isResolved, reviewId = null }) {
  return {
    id,
    isResolved,
    comments: { nodes: [{ id: `${id}-c1`, databaseId: 1001, body: "Tighten this sentence.", author: { login: "copilot-pull-request-reviewer", __typename: "Bot" }, ...(reviewId ? { pullRequestReview: { id: reviewId } } : {}) }] },
  };
}

function dispositionComment({ reviewId, head = HEAD, kind = "operator", login = "maintainer", association = "OWNER", type = "User" }) {
  const tail = kind === "operator" ? "operator" : `fix=${kind}`;
  return {
    id: 501,
    body: `Disposition recorded.\n<!-- dev-loops:copilot-body-disposition review=${reviewId} head=${head} ${tail} -->`,
    user: { login, type },
    author_association: association,
  };
}

const OLDER = "d".repeat(40);
const OLDER_REVIEW = { id: "PRR_older", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: OLDER }, submittedAt: "2026-09-22T08:00:00Z" };
const compareEntry = (base, head, status) => ({ matchByClaims: true, assertArgs: ["api", `repos/${REPO}/compare/${base}...${head}`], stdout: line({ status }) });
// A fix record for PRR_prior: FIX is after PRIOR and contained in HEAD.
const FIX_AFTER_PRIOR = [compareEntry(PRIOR, FIX, "ahead"), compareEntry(FIX, HEAD, "ahead")];

const commentsEntry = (dispositions) => ({ matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`, "--jq", ".[]"], stdout: dispositions.map(line).join("") });
// The PR's base branch, declared so the base-relative reduction runs on every
// row instead of failing open on an unmatched call.
const BASE_REF_ENTRY = { matchByClaims: true, assertArgs: ["pr", "view", String(PR), "--json", "baseRefName"], stdout: "main\n" };

// The single scenario table: prior Copilot review on PRIOR, current head HEAD.
// `prOwn` is the PR's own diff (compare main...HEAD); it defaults to the delta.
// The comment stream is declared twice: the body-feedback resolver and the
// carry predicate each read it once. `gatePassedRead` declares the below-cap
// gate-passed read (issue comments, then PR reviews) only for scenarios that
// reach it: `{ issueComments, prReviews }` raw API items.
const slurpEntry = (path, items) => ({ matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", path], stdout: line([items]) });
function scenario({ priorBody = "", threads = [], delta = DOCS_DELTA, prOwn = delta, dispositions = [], olderReviews = [], extraShared = [], reviews: reviewsOverride = null, gatePassedRead = null } = {}) {
  const reviews = reviewsOverride ?? [...olderReviews, { id: "PRR_prior", author: { login: COPILOT }, state: "COMMENTED", body: priorBody, commit: { oid: PRIOR }, submittedAt: "2026-09-22T10:00:00Z" }];
  const shared = [
    ...extraShared,
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/compare/${PRIOR}...${HEAD}`], stdout: line(delta) },
    BASE_REF_ENTRY,
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/compare/main...${HEAD}`], stdout: line(prOwn) },
    { matchByClaims: true, assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: line({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } }) },
    commentsEntry(dispositions),
    commentsEntry(dispositions),
    ...(gatePassedRead ? [
      // The gate-evidence reader also resolves the viewer for its trusted-or-viewer filter (ADR 0248).
      { matchByClaims: true, assertArgs: ["api", "user"], stdout: line({ login: "fixture-viewer" }) },
      slurpEntry(`repos/${REPO}/issues/${PR}/comments?per_page=100`, gatePassedRead.issueComments ?? []),
      { ...slurpEntry(`repos/${REPO}/pulls/${PR}/reviews?per_page=100`, gatePassedRead.prReviews ?? []), ...(gatePassedRead.reviewsFail ? { exitCode: 1, stdout: "" } : {}) },
    ] : []),
  ];
  return { reviews, shared, gateComments: gatePassedRead?.issueComments ?? [] };
}

// The draft_gate evidence both tools read to adjust the round count at the cap.
function gateEvidenceEntry(extraComments = []) {
  return {
    matchByClaims: true,
    assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
    stdout: line([[...extraComments, {
      id: 21,
      body: ["Gate review: draft_gate", `Reviewed head SHA: ${PRIOR}`, "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
      html_url: "https://example.test/comment/21",
      updated_at: "2026-09-22T09:00:00Z",
    }]]),
  };
}

const NO_COPILOT_REQUEST_ENTRY = { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: line({ users: [], teams: [] }) };
const REVIEWS_ENTRY ={ matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${PR}/reviews?per_page=100`], stdout: "[]\n" };

// The second CI read of a green head whose Copilot review sits on an earlier head. A tool can read it twice.
const ciRead = (leaf, body) => ({ matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${HEAD}/${leaf}?per_page=100`], stdout: line([body]) });
const CI_READS = [1, 2].flatMap(() => [
  ciRead("check-runs", { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" } }] }),
  ciRead("status", { state: "success", total_count: 0, statuses: [] }),
  // The gate-evidence reads of the round reset, past the reads that a row declares itself.
  ...["issues", "pulls"].map((kind) => ({ matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/${kind}/${PR}/${kind === "issues" ? "comments" : "reviews"}?per_page=100`], stdout: "[[]]\n" })),
]);

// Every gh call must match a declared fixture: no row may pass on the mock's
// unmatched-call exit code.
function strictRunChild(entries) {
  const mock = makeGhMock(entries);
  const unmatched = [];
  const runChild = async (...args) => {
    const result = await mock.runChild(...args);
    if (result.code === 97) unmatched.push(args[1].join(" "));
    return result;
  };
  return { runChild: useGhBridge(runChild), calls: mock.calls, unmatched };
}

function requestEntries({ reviews, shared, gateComments }) {
  const prView = { matchByClaims: true, assertArgs: ["pr", "view", String(PR), "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: line({ headRefOid: HEAD, isDraft: false, state: "OPEN", number: PR, reviews, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }) };
  return [
    // The PR comment check of a review request.
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`, "--paginate", "--jq", ".[]"], stdout: "" },
    gateEvidenceEntry(gateComments),
    REVIEWS_ENTRY,
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`, "-X", "POST"], stdout: line({ requested_reviewers: [{ login: COPILOT }] }) },
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: line({ users: [], teams: [] }) },
    prView,
    ...shared,
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: line({ users: [{ login: "Copilot" }], teams: [] }) },
    prView,
    ...CI_READS,
    // The internal-only read before a request: a consumer file, so the request goes out.
    { matchByClaims: true, assertArgs: ["pr", "diff", String(PR), "--name-only"], stdout: "src/a.mjs\n" },
  ];
}

function detectorEntries({ reviews, shared, gateComments }, { extra = [], files, formallyRequested = true } = {}) {
  return [
    {
      matchByClaims: true,
      assertArgs: ["pr", "view", String(PR), "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
      stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews, ...(files ? { files } : {}) }),
    },
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: line({ users: [], teams: [] }) },
    { matchByClaims: true, assertArgs: ["pr", "view", String(PR), "--json", "headRefOid"], stdout: line({ headRefOid: HEAD }) },
    // Lazy base-ref fetch for the clean cross-head gate-marker carry candidate (#2752).
    { matchByClaims: true, assertArgs: ["pr", "view", String(PR), "--json", "baseRefName"], stdout: line({ baseRefName: "main" }) },
    gateEvidenceEntry(gateComments),
    REVIEWS_ENTRY,
    { matchByClaims: true, assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'], stdout: formallyRequested ? `${COPILOT}\n` : "" },
    ...shared,
    ...extra,
    ...CI_READS,
  ];
}

function runtimeFor(entries, { root = capRoot, markerDir = checkpointDir } = {}) {
  const { runChild, calls } = makeGhMock(entries);
  return { runtime: { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: root, checkpointDir: markerDir }, calls };
}

async function runRequestTool(fixture, { root = capRoot, markerDir = checkpointDir } = {}) {
  const { runChild, unmatched } = strictRunChild(requestEntries(fixture));
  const result = await performCopilotReviewRequest(
    { repo: REPO, pr: PR, checkpointDir: markerDir },
    { env: {}, ghCommand: "gh", runChild, repoRoot: root, delayImpl: async () => {} },
  );
  assert.deepEqual(unmatched, [], "request tool made an undeclared gh call");
  return result;
}

async function runDetector(fixture, options = {}) {
  const { runtime } = runtimeFor([], options);
  const { runChild, unmatched } = strictRunChild(detectorEntries(fixture, options));
  const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR, lightweight: options.lightweight === true }, { ...runtime, runChild, checkBaseFreshness: async () => ({ ok: true, status: "base_current" }) });
  assert.deepEqual(unmatched, [], "detector made an undeclared gh call");
  return result;
}

const CASES = [
  { name: "one resolved thread (the observed deadlock shape)", fixture: { threads: [thread({ isResolved: true })] }, carried: true },
  { name: "no thread, plain body", fixture: {}, carried: true },
  // Below the cap a review with a thread of its own does not converge before the gate passes (COPILOT-STATE-CONVERGED-BELOW-CAP).
  { name: "changes-recommended body, its thread resolved", fixture: { priorBody: YELLOW, threads: [thread({ isResolved: true, reviewId: "PRR_prior" })] }, carried: false },
  // Thread attribution: only a thread the prior review opened counts.
  {
    name: "body-only changes-recommended, only an older review's resolved thread, no record",
    fixture: { priorBody: YELLOW, olderReviews: [OLDER_REVIEW], threads: [thread({ isResolved: true, reviewId: "PRR_older" })] },
    root: "wide",
    carried: false,
  },
  {
    name: "changes-recommended body, resolved thread without review attribution",
    fixture: { priorBody: YELLOW, threads: [thread({ isResolved: true })] },
    carried: false,
  },
  {
    name: "body-only changes-recommended, trusted fix record after the review commit (a fix-form record does not converge below the cap)",
    fixture: { priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior", kind: FIX })], extraShared: [...FIX_AFTER_PRIOR, ...FIX_AFTER_PRIOR] },
    carried: false,
  },
  {
    name: "body-only changes-recommended, fix record naming the review commit itself",
    fixture: { priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior", kind: PRIOR })] },
    carried: false,
  },
  // An unresolved thread keeps the pre-existing route: resolve the thread first.
  { name: "one unresolved thread", fixture: { threads: [thread({ isResolved: false })] }, carried: false, nextAction: PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS },
  // Converged-once never checks the delta, so a code delta carries too.
  { name: "code delta, one resolved thread", fixture: { threads: [thread({ isResolved: true })], delta: CODE_DELTA }, carried: true },
  { name: "body-only changes-recommended, no record", fixture: { priorBody: YELLOW }, carried: false },
  // The body-blocking set: an unrecognized disposition header fails closed, and
  // the soft needs-a-closer-look non-approval carries without a record.
  { name: "body-only unrecognized disposition header, no record", fixture: { priorBody: "### 🟣 Something new\n\nBody." }, carried: false },
  { name: "body-only needs-a-closer-look, no record", fixture: { priorBody: "### 🔵 Needs a closer look\n\nBody." }, carried: true },
  {
    name: "body-only changes-recommended, trusted operator record",
    fixture: { priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior" })] },
    carried: true,
    bodyDisposition: true,
  },
  {
    name: "body-only changes-recommended, untrusted record",
    fixture: { priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior", association: "CONTRIBUTOR" })] },
    carried: false,
  },
];

describe("carried convergence: request tool and gate coordination detector agree", () => {
  for (const { name, fixture, carried, root, bodyDisposition = false, nextAction = PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW } of CASES) {
    it(name, async () => {
      const options = root === "wide" ? { root: wideRoot } : {};
      const withGateRead = { gatePassedRead: {}, ...fixture };
      const request = await runRequestTool(scenario(withGateRead), options);
      const detected = await runDetector(scenario(withGateRead), options);
      const suppressed = request.status === "suppressed_post_convergence";
      assert.equal(suppressed, carried, `request tool status ${request.status}`);
      assert.equal(detected.carriedConvergence !== null, carried);
      assert.equal(suppressed, detected.carriedConvergence !== null, "request tool and detector must agree");
      if (carried) {
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.ok(detected.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
        assert.equal(detected.carriedConvergence.source, "converged_once");
        assert.equal(detected.carriedConvergence.sourceReviewId, "PRR_prior");
        assert.equal(detected.carriedConvergence.sourceHeadSha, PRIOR);
        assert.equal(typeof detected.carriedConvergence.reason, "string");
        assert.equal(detected.carriedConvergence.bodyDisposition !== null, bodyDisposition);
      } else {
        assert.equal(request.status, "requested");
        assert.equal(detected.nextAction, nextAction);
        assert.ok(detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
      }
    });
  }
});

test("upsert-checkpoint-verdict's gate-entry check accepts pre_approval_gate for the resolved-thread docs-only shape", async () => {
  const fixture = scenario({ threads: [thread({ isResolved: true })] });
  const { runtime } = runtimeFor(detectorEntries(fixture));
  const coordinationContext = await loadPrGateCoordinationContext({ repo: REPO, pr: PR }, runtime);
  assert.equal(coordinationContext.postConvergenceReviewSuppressed, true);
  const coordination = evaluatePrGateCoordination(buildCoordinationEvaluatorInput({
    coordinationContext,
    maxCopilotRounds: 2,
    draftGateConfig: resolveGateConfig({}, "draft"),
    preApprovalGateConfig: resolveGateConfig({}, "preApproval"),
    reviewMode: null,
  }));
  assert.ok(coordination.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  assert.ok(!coordination.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
});

test("resolveCarriedConvergence refuses without a gh call when a request is outstanding or a thread is unresolved", async () => {
  const { runChild, calls } = makeGhMock([]);
  const prData = { reviews: scenario().reviews };
  const base = { repo: REPO, pr: PR, currentHeadSha: HEAD, prData, reviewThreads: [] };
  assert.equal((await resolveCarriedConvergence({ ...base, copilotReviewRequestStatus: "requested", unresolvedThreadCount: 0 }, { runChild })).carried, false);
  assert.equal((await resolveCarriedConvergence({ ...base, copilotReviewRequestStatus: "none", unresolvedThreadCount: 1 }, { runChild })).carried, false);
  assert.equal(calls.length, 0);
});

// Round cap (cap = 2): two Copilot rounds on the current head, the latest a
// body-only changes-recommended review with no thread.
function capReviews() {
  return [
    { id: "PRR_round1", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: HEAD }, submittedAt: "2026-09-22T10:00:00Z" },
    { id: "PRR_round2", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: HEAD }, submittedAt: "2026-09-22T11:00:00Z" },
  ];
}

function capFixture(dispositions = []) {
  return {
    reviews: capReviews(),
    shared: [
      { matchByClaims: true, assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: line({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`, "--jq", ".[]"], stdout: dispositions.map(line).join("") },
    ],
  };
}

const CAP_CASES = [
  { name: "no disposition record", dispositions: [], cleared: false },
  { name: "trusted operator record for the current head", dispositions: [dispositionComment({ reviewId: "PRR_round2" })], cleared: true },
  // The finding sits on a current-head review, so no fix commit can be after it: only the operator, reject= and defer= forms clear.
  // The compare from the review commit (HEAD) to FIX reports `behind`.
  { name: "trusted fix record for a current-head review", dispositions: [dispositionComment({ reviewId: "PRR_round2", kind: FIX })], extra: [compareEntry(HEAD, FIX, "behind")], cleared: false },
  { name: "record for a stale head", dispositions: [dispositionComment({ reviewId: "PRR_round2", head: PRIOR })], cleared: false },
  { name: "record naming a different review", dispositions: [dispositionComment({ reviewId: "PRR_round1" })], cleared: false },
  { name: "record by an untrusted author", dispositions: [dispositionComment({ reviewId: "PRR_round2", association: "NONE" })], cleared: false },
  { name: "record by a bot", dispositions: [dispositionComment({ reviewId: "PRR_round2", login: "helper[bot]", type: "Bot" })], cleared: false },
  { name: "numeric review id marker for a node-id review", dispositions: [dispositionComment({ reviewId: "5648696420" })], cleared: false, mismatch: true },
];

describe("round cap: body-only Copilot feedback goes to the judge unless a recorded disposition clears it", () => {
  for (const { name, dispositions, extra = [], cleared, mismatch = false } of CAP_CASES) {
    it(`gate coordination detector: ${name}`, async () => {
      const detected = await runDetector(capFixture(dispositions), { extra });
      if (cleared) {
        assert.equal(detected.lifecycleState, "round_cap_clean_fallback");
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.equal(detected.copilotBodyDisposition.reviewId, "PRR_round2");
        assert.equal(detected.copilotBodyDisposition.headSha, HEAD);
        assert.equal(detected.copilotBodyJudgeFinding, null);
      } else {
        // GATE-EXEC-COPILOT-BODY-TO-JUDGE: no marker, so the judge gets the finding and gate entry is open.
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.ok(!detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
        assert.equal(detected.copilotBodyDisposition, null);
        assert.equal(detected.copilotBodyJudgeFinding.angle, "copilot-body");
      }
      if (cleared) assert.equal(detected.copilotBodyDispositionRequired, null);
      else {
        // Non-blocking advisory: the exact node-id marker line.
        assert.equal(detected.copilotBodyDispositionRequired.reviewId, "PRR_round2");
        assert.equal(detected.copilotBodyDispositionRequired.markerLine, `<!-- dev-loops:copilot-body-disposition review=PRR_round2 head=${HEAD} operator -->`);
        assert.equal(detected.copilotBodyDispositionRequired.reasonCode, mismatch ? "review_id_mismatch" : undefined);
      }
    });

    it(`copilot loop detector: ${name}`, async () => {
      const fixture = capFixture(dispositions);
      const { runChild, unmatched } = strictRunChild([
        { matchByClaims: true, assertArgs: ["pr", "view", String(PR)], stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: fixture.reviews }) },
        ...fixture.shared,
        ...extra,
        NO_COPILOT_REQUEST_ENTRY,
        ...CI_READS,
      ]);
      const snapshot = await autoDetectSnapshot({ repo: REPO, pr: PR },{ env: {}, ghCommand: "gh", runChild });
      assert.deepEqual(unmatched, []);
      assert.equal(snapshot.copilotBodyFeedbackUnresolved, !cleared);
      const interpretation = interpretLoopState(snapshot, { maxCopilotRounds: 2 });
      assert.equal(interpretation.state === "round_cap_clean_fallback", cleared);
    });
  }
});

// A defer= record bound to the pre_approval_gate judge ledger is the agent route at the round cap.
describe("round cap: a judge-bound defer record clears the body finding", () => {
  const deferRecord = { ...dispositionComment({ reviewId: "PRR_round2" }), body: `<!-- dev-loops:copilot-body-disposition review=PRR_round2 head=${HEAD} defer=pre_approval_gate -->` };
  const cases = [
    { name: "a low finding the judge deferred", findings: [{ angle: "copilot-body", reviewId: "PRR_round2", severity: "low", summary: "s", judgeDisposition: "defer" }], cleared: true },
    { name: "a high finding the judge deferred", findings: [{ angle: "copilot-body", reviewId: "PRR_round2", severity: "high", summary: "s", judgeDisposition: "defer" }], cleared: false },
    { name: "a finding the judge acted on", findings: [{ angle: "copilot-body", reviewId: "PRR_round2", severity: "low", summary: "s", judgeDisposition: "act" }], cleared: false },
    { name: "another review's rejected finding", findings: [{ angle: "copilot-body", reviewId: "PRR_other", severity: "low", summary: "s", judgeDisposition: "reject" }], cleared: false },
    { name: "no ledger", findings: null, cleared: false },
  ];
  for (const { name, findings, cleared } of cases) {
    it(`copilot loop detector: ${name}`, async () => {
      const ledgerRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-judge-ledger-"));
      try {
        await writeFile(path.join(ledgerRoot, ".devloops"), "");
        if (findings) {
          const file = path.join(ledgerRoot, buildLogPath({ repo: REPO, pr: PR, gate: "pre_approval_gate", headSha: HEAD, tmpRoot: "tmp" }));
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, JSON.stringify({ findings }));
        }
        const fixture = capFixture([deferRecord]);
        const { runChild } = strictRunChild([
          { matchByClaims: true, assertArgs: ["pr", "view", String(PR)], stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: fixture.reviews }) },
          ...fixture.shared,
          NO_COPILOT_REQUEST_ENTRY,
          ...CI_READS,
        ]);
        const snapshot = await autoDetectSnapshot({ repo: REPO, pr: PR },{ env: {}, ghCommand: "gh", runChild, cwd: ledgerRoot });
        assert.equal(snapshot.copilotBodyFeedbackUnresolved, !cleared);
        assert.equal(interpretLoopState(snapshot, { maxCopilotRounds: 2 }).state === "round_cap_clean_fallback", cleared);
      } finally {
        await rm(ledgerRoot, { recursive: true, force: true });
      }
    });
  }
});

describe("copilot-body-disposition record format and trust rule", () => {
  it("parses the fix and operator forms and rejects malformed markers", () => {
    assert.deepEqual(parseCopilotBodyDispositionMarker(`<!-- dev-loops:copilot-body-disposition review=R1 head=${HEAD} fix=${FIX} -->`), { reviewId: "R1", headSha: HEAD, fixSha: FIX, operator: false });
    assert.deepEqual(parseCopilotBodyDispositionMarker(`<!-- dev-loops:copilot-body-disposition review=R1 head=${HEAD} operator -->`), { reviewId: "R1", headSha: HEAD, fixSha: null, operator: true });
    assert.equal(parseCopilotBodyDispositionMarker(`<!-- dev-loops:copilot-body-disposition review=R1 head=abc operator -->`), null);
    assert.equal(parseCopilotBodyDispositionMarker(`<!-- dev-loops:copilot-body-disposition review=R1 head=${HEAD} -->`), null);
  });

  it("trusts only OWNER/MEMBER/COLLABORATOR humans", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      assert.equal(isTrustedDispositionAuthor({ user: { login: "maintainer", type: "User" }, author_association: association }), true);
    }
    assert.equal(isTrustedDispositionAuthor({ user: { login: "drive-by", type: "User" }, author_association: "CONTRIBUTOR" }), false);
    assert.equal(isTrustedDispositionAuthor({ user: { login: "Copilot", type: "User" }, author_association: "OWNER" }), false);
    assert.equal(isTrustedDispositionAuthor({ user: { login: "helper[bot]", type: "Bot" }, author_association: "OWNER" }), false);
  });

  it("does not clear on an unreadable comment stream or an uncontained fix commit", async () => {
    const failing = makeGhMock([{ assertArgs: ["api"], exitCode: 1, stdout: "", stderr: "boom" }]);
    assert.equal((await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1" }, { runChild: failing.runChild })).cleared, false);
    const uncontained = makeGhMock([
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`], stdout: line(dispositionComment({ reviewId: "R1", kind: FIX })) },
      compareEntry(PRIOR, FIX, "ahead"),
      compareEntry(FIX, HEAD, "diverged"),
    ]);
    let unread = 0;
    const onUnread = () => { unread += 1; };
    assert.equal((await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1", reviewCommitSha: PRIOR }, { runChild: uncontained.runChild, onUnread })).cleared, false);
    assert.equal(unread, 0, "a diverged compare is an answer");
    const failedCompare = makeGhMock([
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`], stdout: line(dispositionComment({ reviewId: "R1", kind: FIX })) },
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/compare/${PRIOR}...${FIX}`], exitCode: 1, stdout: "", stderr: "boom" },
    ]);
    assert.equal((await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1", reviewCommitSha: PRIOR }, { runChild: failedCompare.runChild, onUnread })).cleared, false);
    assert.equal(unread, 1);
  });

  it("does not clear when the comment stream holds a malformed line beside a trusted operator record", async () => {
    const { runChild } = makeGhMock([
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`], stdout: `{not json\n${line(dispositionComment({ reviewId: "R1" }))}` },
    ]);
    const record = await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1" }, { runChild });
    assert.equal(record.cleared, false);
    assert.match(record.reason, /unreadable/);
  });

  it("clears on a fix commit strictly after the review commit and contained in the head", async () => {
    const { runChild } = makeGhMock([
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`], stdout: line(dispositionComment({ reviewId: "R1", kind: FIX })) },
      ...FIX_AFTER_PRIOR,
    ]);
    assert.equal((await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1", reviewCommitSha: PRIOR }, { runChild })).cleared, true);
  });

  it("refuses a fix record naming the review commit itself, without a compare call", async () => {
    const { runChild, calls } = makeGhMock([
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`], stdout: line(dispositionComment({ reviewId: "R1", kind: PRIOR })) },
    ]);
    assert.equal((await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1", reviewCommitSha: PRIOR }, { runChild })).cleared, false);
    assert.equal(calls.filter((call) => call.args.some((arg) => arg.includes("/compare/"))).length, 0);
  });

  it("refuses a fix record naming a base commit that is not after the review commit", async () => {
    const BASE = "e".repeat(40);
    const { runChild } = makeGhMock([
      { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`], stdout: line(dispositionComment({ reviewId: "R1", kind: BASE })) },
      compareEntry(PRIOR, BASE, "behind"),
      compareEntry(BASE, HEAD, "ahead"),
    ]);
    assert.equal((await resolveCopilotBodyDisposition({ repo: REPO, pr: PR, headSha: HEAD, reviewId: "R1", reviewCommitSha: PRIOR }, { runChild })).cleared, false);
  });

  it("ignores a marker inside a fenced code block, an inline code span, or a quote line", () => {
    const marker = `<!-- dev-loops:copilot-body-disposition review=R1 head=${HEAD} operator -->`;
    assert.equal(parseCopilotBodyDispositionMarker(["Example:", "```", marker, "```"].join("\n")), null);
    assert.equal(parseCopilotBodyDispositionMarker(`Use \`${marker}\` to disposition.`), null);
    assert.equal(parseCopilotBodyDispositionMarker(`> ${marker}`), null);
    assert.notEqual(parseCopilotBodyDispositionMarker(`Recorded.\n${marker}`), null);
  });
});

describe("operator-marker suppression records its carried convergence", () => {
  async function withMarker(fn) {
    const markerDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-carried-convergence-operator-marker-"));
    try {
      await writeSuppressionMarker(
        { repo: REPO, pr: PR, headSha: HEAD, lastReviewedHeadSha: PRIOR, reason: "pure doc/prose bump" },
        { checkpointDir: markerDir },
      );
      await fn(markerDir);
    } finally {
      await rm(markerDir, { recursive: true, force: true });
    }
  }

  it("reports carriedConvergence with source marker and the source review and head", async () => {
    await withMarker(async (markerDir) => {
      const detected = await runDetector(scenario(), { markerDir });
      assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
      assert.equal(detected.carriedConvergence.source, "marker");
      assert.equal(detected.carriedConvergence.sourceReviewId, "PRR_prior");
      assert.equal(detected.carriedConvergence.sourceHeadSha, PRIOR);
    });
  });

  it("does not suppress a body-only changes-recommended prior review with no own thread and no record", async () => {
    await withMarker(async (markerDir) => {
      // The marker path and the carry predicate each read the shared facts.
      const fixture = scenario({ priorBody: YELLOW, extraShared: scenario({ priorBody: YELLOW }).shared });
      const markerCarry = await resolvePostConvergenceReviewSuppressed(
        { repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { reviews: fixture.reviews }, copilotReviewRequestStatus: "none", unresolvedThreadCount: 0, reviewThreads: [] },
        { ...runtimeFor(fixture.shared).runtime, checkpointDir: markerDir },
      );
      assert.equal(markerCarry.carried, false);
      const request = await runRequestTool(fixture, { markerDir });
      assert.equal(request.status, "requested");
    });
  });
});

describe("summarizeCopilotReviews body-finding owner on a timestamp tie", () => {
  const review = (id, body) => ({ id, author: { login: COPILOT }, state: "COMMENTED", body, commit: { oid: HEAD }, submittedAt: "2026-09-22T10:00:00Z" });

  it("names the one signaling review when a signaling and a clean review tie", () => {
    const summary = summarizeCopilotReviews([review("R_clean", ""), review("R_yellow", YELLOW)], { headSha: HEAD });
    assert.equal(summary.hasBodyFindingOnCurrentHead, true);
    assert.equal(summary.bodyFindingReviewId, "R_yellow");
  });

  it("names no review when two signaling reviews tie, so no record can clear the finding", () => {
    const summary = summarizeCopilotReviews([review("R_a", YELLOW), review("R_b", YELLOW)], { headSha: HEAD });
    assert.equal(summary.hasBodyFindingOnCurrentHead, true);
    assert.equal(summary.bodyFindingReviewId, null);
  });
});

describe("current-head body finding: request tool and detector agree through the shared resolver", () => {
  const headYellow = [{ id: "PRR_head", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: HEAD }, submittedAt: "2026-09-22T10:00:00Z" }];
  const fixture = (dispositions) => scenario({ reviews: headYellow, dispositions });

  it("an operator record settles the head: the tool does not re-request and the detector opens pre_approval_gate", async () => {
    const dispositions = [dispositionComment({ reviewId: "PRR_head" })];
    const request = await runRequestTool(fixture(dispositions), { root: wideRoot });
    const detected = await runDetector(fixture(dispositions), { root: wideRoot });
    assert.equal(request.status, "suppressed_same_head_clean");
    assert.equal(detected.copilotBodyDisposition.reviewId, "PRR_head");
    assert.ok(!detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    assert.notEqual(detected.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  });

  it("without a record the tool and loop keep the finding unresolved and the detector routes it to the judge", async () => {
    const request = await runRequestTool(fixture([]), { root: wideRoot });
    const detected = await runDetector(fixture([]), { root: wideRoot });
    assert.notEqual(request.status, "suppressed_same_head_clean");
    assert.equal(detected.copilotBodyDisposition, null);
    // The request tool keeps the marker; gate entry routes the finding to the judge (#2937).
    assert.ok(!detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    assert.notEqual(detected.copilotBodyJudgeFinding, null);
  });
});

// Round cap (cap = 2), earlier head: both rounds on PRIOR, the latest a
// body-only changes-recommended review with no thread; the head advanced to
// HEAD with a docs-only fix.
describe("round cap: an earlier-head body-only finding goes to the judge unless a recorded disposition clears it", () => {
  const priorRounds = [
    { id: "PRR_round1", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: PRIOR }, submittedAt: "2026-09-22T10:00:00Z" },
    { id: "PRR_round2", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: PRIOR }, submittedAt: "2026-09-22T11:00:00Z" },
  ];
  const PRIOR_CAP_CASES = [
    { name: "no disposition record", dispositions: [], cleared: false },
    // The resolver and the carry predicate each verify the fix commit.
    { name: "trusted fix record after the review commit", dispositions: [dispositionComment({ reviewId: "PRR_round2", kind: FIX })], extra: [...FIX_AFTER_PRIOR, ...FIX_AFTER_PRIOR], cleared: true },
    { name: "trusted operator record for the current head", dispositions: [dispositionComment({ reviewId: "PRR_round2" })], cleared: true },
    { name: "operator record naming the earlier clean review", dispositions: [dispositionComment({ reviewId: "PRR_round1" })], cleared: false },
    // A significant code fix opens a new Copilot cycle without a record. The
    // significant-change check reads the delta a second time.
    {
      name: "no record, significant code fix after the review",
      dispositions: [],
      delta: SIGNIFICANT_CODE_DELTA,
      extra: [{ matchByClaims: true, assertArgs: ["api", `repos/${REPO}/compare/${PRIOR}...${HEAD}`], stdout: line(SIGNIFICANT_CODE_DELTA) }],
      files: [{ path: "scripts/loop/foo.mjs" }],
      cleared: false,
      reopened: true,
    },
  ];
  for (const { name, dispositions, extra = [], delta, files, cleared, reopened = false } of PRIOR_CAP_CASES) {
    const fixture = () => scenario({ reviews: priorRounds, dispositions, extraShared: extra, ...(delta ? { delta } : {}) });

    it(`gate coordination detector: ${name}`, async () => {
      const detected = await runDetector(fixture(), { files });
      if (reopened) {
        // #2937: the body finding does not hold the round-cap fallback at gate entry, so the
        // judge gets it and gate entry opens instead of a Copilot re-request.
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.notEqual(detected.copilotBodyJudgeFinding, null);
        assert.equal(detected.carriedConvergence, null);
      } else if (cleared) {
        assert.equal(detected.lifecycleState, "round_cap_clean_fallback");
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.equal(detected.copilotBodyDispositionRequired, null);
        assert.equal(detected.copilotBodyDisposition.reviewId, "PRR_round2");
        assert.equal(detected.copilotBodyDisposition.headSha, HEAD);
      } else {
        // GATE-EXEC-COPILOT-BODY-TO-JUDGE: the earlier-head finding goes to the judge and gate entry is open.
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.ok(!detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
        assert.equal(detected.lifecycleState, "round_cap_clean_fallback");
        assert.ok(detected.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
        assert.equal(detected.copilotBodyDispositionRequired.reviewId, "PRR_round2");
        assert.equal(detected.copilotBodyDispositionRequired.question, `Approve Copilot body disposition for ${REPO} PR #${PR} review PRR_round2 at head ${HEAD}?`);
        assert.equal(detected.copilotBodyJudgeFinding.angle, "copilot-body");
      }
    });

    it(`copilot loop detector: ${name}`, async () => {
      const { reviews, shared } = fixture();
      const { runChild } = makeGhMock([
        { matchByClaims: true, assertArgs: ["pr", "view", String(PR)], stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews }) },
        ...shared,
        NO_COPILOT_REQUEST_ENTRY,
      ]);
      const snapshot = await autoDetectSnapshot({ repo: REPO, pr: PR },{ env: {}, ghCommand: "gh", runChild });
      assert.equal(snapshot.copilotBodyFeedbackUnresolved, false);
      assert.equal(snapshot.copilotPriorHeadBodyFeedbackUnresolved, !cleared);
      const interpretation = interpretLoopState({ ...snapshot, ciStatus: "success" }, { maxCopilotRounds: 2 });
      assert.equal(interpretation.state, cleared ? "round_cap_clean_fallback" : "round_cap_reached");
      // Every row stays open to a new cycle on a significant post-convergence change.
      assert.equal(interpretation.roundCapReopenEligible, true);
      // Below the cap the earlier-head finding does not change routing: a fresh
      // Copilot review can still supersede it.
      assert.notEqual(interpretLoopState({ ...snapshot, ciStatus: "success" }, { maxCopilotRounds: 5 }).state, "round_cap_reached");
    });

    it(`request tool never re-requests: ${name}`, async () => {
      // The carry check and the cap eligibility check each read the thread list once.
      const built = fixture();
      const threadRead = built.shared.find((entry) => entry.assertArgs.includes("graphql"));
      const request = await runRequestTool({ ...built, shared: [...built.shared, threadRead] });
      assert.equal(request.status, cleared ? "suppressed_post_convergence" : "round_cap_reached");
    });
  }
});

// At the cap, each blocker other than the earlier-head body finding keeps the
// cycle closed: a significant change must not reopen Copilot past it.
describe("round cap: an earlier-head body finding reopens a cycle only on an otherwise clean head", () => {
  const capSnapshot = {
    prExists: true,
    prNumber: PR,
    currentHeadSha: HEAD,
    copilotReviewPresent: true,
    copilotReviewRoundCount: 2,
    ciStatus: "success",
    copilotPriorHeadBodyFeedbackUnresolved: true,
  };
  const BLOCKERS = [
    { name: "an unresolved thread", patch: { unresolvedThreadCount: 1 }, state: "round_cap_reached" },
    { name: "a current-head body finding", patch: { copilotBodyFeedbackUnresolved: true }, state: "round_cap_reached" },
    { name: "non-green CI", patch: { ciStatus: "failure" }, state: "round_cap_reached" },
    // An in-flight request leaves the not-clean cap to the normal routing.
    { name: "a review in flight", patch: { copilotReviewRequestStatus: "requested" }, state: null },
  ];

  it("the earlier-head body finding alone is reopen-eligible", () => {
    const interpretation = interpretLoopState(capSnapshot, { maxCopilotRounds: 2 });
    assert.equal(interpretation.state, "round_cap_reached");
    assert.equal(interpretation.roundCapReopenEligible, true);
  });

  for (const { name, patch, state } of BLOCKERS) {
    it(`${name} blocks the reopen`, () => {
      const interpretation = interpretLoopState({ ...capSnapshot, ...patch }, { maxCopilotRounds: 2 });
      if (state) assert.equal(interpretation.state, state);
      else assert.notEqual(interpretation.state, "round_cap_clean_fallback");
      assert.equal(interpretation.roundCapReopenEligible, false);
    });
  }
});

describe("latest-review timestamp tie fails closed", () => {
  const tied = (id, body) => ({ id, author: { login: COPILOT }, state: "COMMENTED", body, commit: { oid: PRIOR }, submittedAt: "2026-09-22T10:00:00Z" });
  const carry = async (reviews, dispositions = []) => {
    const fixture = scenario({ reviews, dispositions });
    const { runtime } = runtimeFor(fixture.shared, { root: wideRoot });
    return resolveCarriedConvergence(
      { repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { reviews }, copilotReviewRequestStatus: "none", unresolvedThreadCount: 0, reviewThreads: [] },
      runtime,
    );
  };

  it("a changes-recommended review tied with a clean one blocks the carry in either array order", async () => {
    assert.equal((await carry([tied("R_clean", ""), tied("R_yellow", YELLOW)])).carried, false);
    assert.equal((await carry([tied("R_yellow", YELLOW), tied("R_clean", "")])).carried, false);
  });

  it("names the blocking review as the latest, and flags two tied blocking reviews as ambiguous", () => {
    assert.equal(resolveLatestCopilotReview({ reviews: [tied("R_yellow", YELLOW), tied("R_clean", "")] }).review.id, "R_yellow");
    const ambiguous = resolveLatestCopilotReview({ reviews: [tied("R_a", YELLOW), tied("R_b", YELLOW)] });
    assert.equal(ambiguous.ambiguousBlockingTie, true);
  });

  it("orders by the raw submittedAt string, as summarizeCopilotReviews does, so a malformed later timestamp keeps the blocking review", () => {
    const clean = tied("R_clean", "");
    const malformed = { ...tied("R_yellow", YELLOW), submittedAt: "not-a-timestamp" };
    assert.equal(resolveLatestCopilotReview({ reviews: [malformed, clean] }).review.id, "R_yellow");
  });

  it("treats reviews that all lack a timestamp as tied, so a blocking one wins in either array order", () => {
    const untimed = (id, body) => ({ ...tied(id, body), submittedAt: undefined });
    assert.equal(resolveLatestCopilotReview({ reviews: [untimed("R_yellow", YELLOW), untimed("R_clean", "")] }).review.id, "R_yellow");
    assert.equal(resolveLatestCopilotReview({ reviews: [untimed("R_clean", ""), untimed("R_yellow", YELLOW)] }).review.id, "R_yellow");
  });

  it("two tied clean reviews still carry", async () => {
    assert.equal((await carry([tied("R_a", ""), tied("R_b", "")])).carried, true);
  });

  it("a trusted record naming one of two tied changes-recommended reviews clears neither the carry nor the round-cap block", async () => {
    const reviews = [
      { id: "R_round1", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: PRIOR }, submittedAt: "2026-09-22T09:00:00Z" },
      tied("R_a", YELLOW),
      tied("R_b", YELLOW),
    ];
    // Name the review the resolver selects, so only the tie guard refuses.
    const owner = resolveLatestCopilotReview({ reviews }).review.id;
    const dispositions = [dispositionComment({ reviewId: owner })];
    const carried = await carry(reviews, dispositions);
    assert.equal(carried.carried, false);
    assert.match(carried.reason, /share a timestamp/);

    const { shared } = scenario({ reviews, dispositions });
    const { runChild } = makeGhMock([
      { matchByClaims: true, assertArgs: ["pr", "view", String(PR)], stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews }) },
      ...shared,
      NO_COPILOT_REQUEST_ENTRY,
    ]);
    const snapshot = await autoDetectSnapshot({ repo: REPO, pr: PR },{ env: {}, ghCommand: "gh", runChild });
    assert.equal(snapshot.copilotPriorHeadBodyFeedbackUnresolved, true);
    assert.equal(interpretLoopState({ ...snapshot, ciStatus: "success" }, { maxCopilotRounds: 2 }).state, "round_cap_reached");
  });
});

test("resolveCarriedConvergence refuses a docs-only carry when the review-thread list is unreadable", async () => {
  const { reviews, shared } = scenario();
  const unreadable = shared.map((entry) => (entry.assertArgContains?.includes("reviewThreads") ? { ...entry, stdout: "", exitCode: 1 } : entry));
  const { runtime } = runtimeFor(unreadable, { root: wideRoot });
  const carried = await resolveCarriedConvergence(
    { repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { reviews }, copilotReviewRequestStatus: "none" },
    runtime,
  );
  assert.deepEqual(carried, { carried: false, reason: "the review-thread list is unavailable" });
});

describe("decideDeltaFiles over readCompare fails closed on a malformed compare payload", () => {
  const fetchDeltaChangedFiles = async (target, runtime) => decideDeltaFiles((await readCompare(target, runtime)).payload);
  const fetchFor = (payload) => fetchDeltaChangedFiles(
    { repo: REPO, base: PRIOR, head: HEAD },
    { env: {}, runChild: useGhBridge(async () => ({ code: 0, stdout: line(payload) })) },
  );

  it("reads a well-formed delta", async () => {
    assert.deepEqual(await fetchFor(DOCS_DELTA), ["docs/guide.md"]);
  });

  it("returns null when the files array is missing or not an array", async () => {
    assert.equal(await fetchFor({ status: "ahead" }), null);
    assert.equal(await fetchFor({ status: "ahead", files: {} }), null);
  });

  it("returns null when any entry lacks a valid filename", async () => {
    assert.equal(await fetchFor({ status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }, { status: "modified" }] }), null);
    assert.equal(await fetchFor({ status: "ahead", files: [{ filename: "  ", status: "modified" }] }), null);
  });

  it("returns null for a rename or copy entry, a non-ahead status, and a page at the 300-file cap", async () => {
    assert.equal(await fetchFor({ status: "ahead", files: [{ filename: "docs/a.md", status: "renamed" }] }), null);
    assert.equal(await fetchFor({ status: "ahead", files: [{ filename: "docs/a.md", status: "copied" }] }), null);
    assert.equal(await fetchFor({ ...DOCS_DELTA, status: "diverged" }), null);
    const page = (count) => ({ status: "ahead", files: Array.from({ length: count }, (_, i) => ({ filename: `docs/${i}.md`, status: "modified" })) });
    assert.equal((await fetchFor(page(299))).length, 299);
    assert.equal(await fetchFor(page(300)), null);
  });

  it("returns null when the gh call exits non-zero, throws, or prints non-JSON", async () => {
    const fetchWith = (runChild) => fetchDeltaChangedFiles({ repo: REPO, base: PRIOR, head: HEAD }, { env: {}, runChild: useGhBridge(runChild) });
    assert.equal(await fetchWith(async () => ({ code: 1, stdout: line(DOCS_DELTA) })), null);
    assert.equal(await fetchWith(async () => { throw new Error("spawn failed"); }), null);
    assert.equal(await fetchWith(async () => ({ code: 0, stdout: "not json" })), null);
  });
});

// ── Converged-once carry ────────────────────────────────────────────────────
//
// One fixture table drives the request tool, the gate coordination detector,
// and merge-pr, so the three agree on every head.

const BLUE = "### 🔵 Needs a closer look\n\nHave a look.";

// merge-pr reads REST-shaped reviews (node_id is the id a record names).
const toRestReview = (review) => ({ node_id: review.id, user: { login: review.author.login }, state: review.state, commit_id: review.commit.oid, body: review.body, submitted_at: review.submittedAt });

async function runMerge(fixture, { threads = [], delta = DOCS_DELTA, prOwn = delta, dispositions = [], maxCopilotRounds = 5 }) {
  const ok = (value) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const runChild = async (_cmd, args) => {
    const joined = args.join(" ");
    const ciRead = ciReadStub(args, { headRefOid: HEAD, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] });
    if (ciRead) return ciRead;
    if (args[0] === "pr" && args[1] === "view" && /headRefOid|mergeStateStatus|closingIssuesReferences/.test(joined)) {
      return ok({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", title: "feat: converged-once", headRefOid: HEAD, headRefName: "", baseRefName: "main", baseRefOid: PRIOR, isDraft: false, state: "OPEN", body: "", closingIssuesReferences: [], url: "https://example.test/pr", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] });
    }
    if (args[0] === "issue" && args[1] === "comment") return ok("");
    if (args[0] === "pr" && args[1] === "view" && joined.includes("baseRefName")) return ok("main\n");
    if (args[0] === "pr" && args[1] === "view" && joined.includes("mergeCommit")) return ok({ mergeCommit: { oid: FIX }, state: "MERGED" });
    if (args[0] === "pr" && args[1] === "merge") return ok({ sha: FIX });
    if (args[0] === "run" && args[1] === "list") return ok([]);
    if (joined.includes(`pulls/${PR}/files`)) return ok([[]]);
    if (joined.includes(`pulls/${PR}/reviews`)) return ok([fixture.reviews.map(toRestReview)]);
    if (joined.includes(`issues/${PR}/comments?per_page`)) return ok([[]]);
    if (joined.includes(`issues/${PR}/comments`)) return ok(dispositions.map((d) => JSON.stringify(d)).join("\n"));
    if (joined.includes("requested_reviewers")) return ok({ users: [], teams: [] });
    if (args[1] === "graphql" && joined.includes("reviewThreads")) return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } });
    if (args[1] === "graphql") return ok({ data: { repository: { pullRequest: { reviewRequests: { nodes: [] }, reviews: { nodes: [] } } } } });
    if (joined.includes(`compare/main...${HEAD}`)) return ok(prOwn);
    if (joined.includes(`compare/${PRIOR}...${HEAD}`)) return ok(delta);
    return { code: 97, stdout: "", stderr: `unexpected gh call: ${joined}` };
  };
  useGhBridge(runChild);
  try {
    return await mergePr({ repo: REPO, pr: PR, humanApprovedBy: "maintainer", method: "squash", stableRelease: false, standingAuthorization: true }, {
      env: { GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1" },
      detectEvidence: async () => ({ ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], currentHeadSha: HEAD, draftGate: null }),
      fetchHeadDeclaredKeys: async () => [],
      fetchPrHead: () => {},
      readDevloopsSource: () => ({ ok: true, raw: null, path: ".devloops" }),
      isAncestor: () => true,
      detectOriginSlug: () => REPO,
      evaluateAdrTripwire: async () => ({ outcome: "pass" }),
      readMergeDiff: () => "",
      checkOperatorPathCommits: () => null,
      loadConfig: async () => ({ config: { refinement: { maxCopilotRounds } }, errors: [] }),
      detectInternalOnlyPr: async () => ({ ok: true, internalOnly: false, files: [] }),
      cwd: process.cwd(),
      // No-op post-merge steps: the real ones would fast-forward and prune the test checkout.
      postMergeSteps: { fastForward: async () => null, worktreeCleanup: async () => null, actions: async () => null },
    });
  } catch (error) {
    if (error?.mergePrFailure) return error.mergePrFailure;
    throw error;
  }
}

const MODE_CASES = [
  { name: "clean review, code delta", fixture: { delta: CODE_DELTA }, carried: true },
  { name: "clean review, docs-only delta", fixture: {}, carried: true },
  { name: "needs-a-closer-look review, code delta", fixture: { priorBody: BLUE, delta: CODE_DELTA }, carried: true },
  { name: "changes-recommended review with its own resolved thread, code delta", fixture: { priorBody: YELLOW, delta: CODE_DELTA, threads: [thread({ isResolved: true, reviewId: "PRR_prior" })], gatePassedRead: {} }, carried: false },
  { name: "unrecognized review with a trusted operator record, code delta", fixture: { priorBody: "### 🟣 Something new\n\nBody.", delta: CODE_DELTA, dispositions: [dispositionComment({ reviewId: "PRR_prior" })], gatePassedRead: {} }, carried: true },
  { name: "body-only changes-recommended review, no thread, no record, code delta", fixture: { priorBody: YELLOW, delta: CODE_DELTA, gatePassedRead: {} }, carried: false },
  { name: "clean review with an unresolved thread, code delta", fixture: { delta: CODE_DELTA, threads: [thread({ isResolved: false, reviewId: "PRR_prior" })] }, carried: false },
];

describe("loop and merge agree on the converged-once carry", () => {
  for (const { name, fixture, carried } of MODE_CASES) {
    it(name, async () => {
      const root = wideRoot;
      const request = await runRequestTool(scenario(fixture), { root });
      const detected = await runDetector(scenario(fixture), { root });
      const merged = await runMerge(scenario(fixture), fixture);
      assert.equal(request.status === "suppressed_post_convergence", carried, `request tool status ${request.status}`);
      assert.equal(detected.carriedConvergence !== null, carried, "detector carriedConvergence");
      assert.equal(merged.merged === true, carried, `merge ${JSON.stringify(merged.failures ?? merged.copilotDisposition)}`);
      if (carried) {
        assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
        assert.equal(detected.carriedConvergence.source, "converged_once");
        assert.equal(merged.copilotDisposition, "converged_once");
        assert.equal(merged.copilotConvergenceState, "no_current_head_review");
        assert.equal(merged.copilotCarriedConvergence.source, "converged_once");
        for (const carry of [detected.carriedConvergence, merged.copilotCarriedConvergence]) {
          assert.equal(carry.sourceReviewId, "PRR_prior");
          assert.equal(carry.sourceHeadSha, PRIOR);
        }
      } else {
        assert.notEqual(request.status, "suppressed_post_convergence");
        assert.ok(detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
        assert.ok(merged.failures.some((failure) => failure.precondition === "copilot_convergence"));
      }
    });
  }
});

// The handoff reads the loop snapshot first, then calls the request tool.
function handoffEntries(fixture) {
  const ciRun = { status: "COMPLETED", conclusion: "SUCCESS", name: "ci" };
  return [
    { matchByClaims: true, assertArgs: ["pr", "view", String(PR), "--repo", REPO], assertArgContains: ["baseRefName"], stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, reviews: fixture.reviews, statusCheckRollup: [ciRun] }) },
    { matchByClaims: true, assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: line({ users: [], teams: [] }) },
    { matchByClaims: true, assertArgs: ["api", "graphql"], stdout: line({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
    { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${HEAD}/check-runs?per_page=100`], stdout: line({ check_runs: [ciRun] }) },
    { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${HEAD}/status?per_page=100`], stdout: line({ statuses: [] }) },
    // Internal-only detection: no changed files.
    { matchByClaims: true, assertArgs: ["pr", "view", String(PR), "--json", "files"], stdout: "" },
    ...requestEntries(fixture),
  ];
}

async function runHandoffTool(fixture, { root }) {
  const { runChild, unmatched } = strictRunChild(handoffEntries(fixture));
  const result = await runHandoff({ repo: REPO, pr: PR }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: root });
  assert.deepEqual(unmatched, [], "handoff made an undeclared gh call");
  return result;
}

describe("below the cap, the handoff, the detector, and merge agree on a post-convergence suppression", () => {
  const ROWS = [
    { mode: "converged-once", fixture: { delta: CODE_DELTA }, status: "suppressed_post_convergence", flag: "suppressedPostConvergence" },
  ];
  for (const { mode, fixture, status, flag } of ROWS) {
    it(`${mode}: the handoff routes to pre_approval_gate, never to a re-request`, async () => {
      const root = wideRoot;
      const handoff = await runHandoffTool(scenario(fixture), { root });
      const detected = await runDetector(scenario(fixture), { root });
      const merged = await runMerge(scenario(fixture), fixture);

      assert.equal(handoff.reviewRequestStatus, status);
      assert.equal(handoff[flag], true);
      assert.equal(handoff.action, "stop");
      assert.equal(handoff.terminal, true);
      assert.equal(handoff.loopDisposition, "done");
      assert.notEqual(handoff.state, "ready_to_rerequest_review");
      assert.match(handoff.nextAction, /pre_approval_gate/);
      assert.doesNotMatch(handoff.nextAction, /Re-request/);
      assert.equal(handoff.requestWatchContract.requestStatus, "none");
      assert.notEqual(handoff.requestWatchContract.routingState, "ready_state_needs_copilot_request");

      assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
      assert.equal(merged.merged, true, JSON.stringify(merged.failures));
    });
  }
});

// The --watch-status readback (what `dev-loops loop info` runs): the loop
// snapshot, then the carry facts fetch, and no requester call.
async function runHandoffReadback(fixture, { root, factsFail = false, factsThrow = false }) {
  const snapshotEntries = handoffEntries(fixture).slice(0, 5);
  const factsArgs = ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid,reviews,files"];
  const facts = { matchByClaims: true, assertArgs: factsArgs, stdout: line({ headRefOid: HEAD, reviews: fixture.reviews, files: [] }), ...(factsFail ? { exitCode: 1, stdout: "" } : {}) };
  // The internal-only read of a requestable state: a consumer file.
  const files = { matchByClaims: true, assertArgs: ["pr", "diff", String(PR), "--repo", REPO, "--name-only"], stdout: "src/a.mjs\n" };
  const strict = strictRunChild([...snapshotEntries, files, ...(factsThrow ? [] : [facts]),...fixture.shared, ...CI_READS]);
  const { unmatched, calls } = strict;
  // factsThrow: the facts spawn rejects (e.g. gh missing) instead of exiting non-zero.
  const runChild = useGhBridge(async (cmd, args, ...rest) => {
    if (factsThrow && JSON.stringify(args) === JSON.stringify(factsArgs)) throw new Error("spawn gh ENOENT");
    return strict.runChild(cmd, args, ...rest);
  });
  const result = await runHandoff({ repo: REPO, pr: PR, watchStatus: "idle" }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: root });
  assert.deepEqual(unmatched, [], "readback made an undeclared gh call");
  assert.ok(!calls.some((call) => JSON.stringify(call).includes("POST")), "readback must never call the requester");
  return result;
}

// #2478: the readback's advised next step must be one the requester executes,
// or be reported as refused with the requester's machine reason.
describe("readback: the handoff's advice agrees with the request tool", () => {
  it("converged once: the readback reports the suppression the request tool returns", async () => {
    const fixture = { delta: CODE_DELTA };
    const readback = await runHandoffReadback(scenario(fixture), { root: wideRoot });
    const request = await runRequestTool(scenario(fixture), { root: wideRoot });

    assert.notEqual(readback.state, "ready_to_rerequest_review");
    assert.doesNotMatch(readback.nextAction, /Re-request/);
    assert.equal(readback.carriedConvergence.source, "converged_once");
    assert.equal(request.status, "suppressed_post_convergence");
    // The request tool embeds the carry's machine reason in `detail`; both
    // sides must name the same carry.
    assert.ok(readback.carriedConvergence.reason.length > 0);
    assert.ok(request.detail.includes(readback.carriedConvergence.reason), `${request.detail} vs ${readback.carriedConvergence.reason}`);
  });

  it("carry facts unavailable: the readback keeps the state and marks the advice unverified", async () => {
    const readback = await runHandoffReadback(scenario({ delta: CODE_DELTA }), { root: wideRoot, factsFail: true });

    assert.equal(readback.state, "ready_to_rerequest_review");
    assert.equal(readback.carriedConvergence, undefined);
    assert.equal(readback.carryUnverified, "carry facts unavailable");
  });

  it("carry facts spawn failure: the readback keeps the state and marks the advice unverified", async () => {
    const readback = await runHandoffReadback(scenario({ delta: CODE_DELTA }), { root: wideRoot, factsThrow: true });

    assert.equal(readback.state, "ready_to_rerequest_review");
    assert.equal(readback.carriedConvergence, undefined);
    assert.equal(readback.carryUnverified, "carry facts unavailable");
  });

  it("unconverged: the readback advises a re-request the request tool executes", async () => {
    const fixture = { priorBody: YELLOW, delta: CODE_DELTA, gatePassedRead: {} };
    const readback = await runHandoffReadback(scenario(fixture), { root: wideRoot });
    const request = await runRequestTool(scenario(fixture), { root: wideRoot });

    assert.equal(readback.state, "ready_to_rerequest_review");
    assert.equal(readback.carriedConvergence, undefined);
    assert.equal(readback.carryUnverified, undefined);
    assert.equal(request.status, "requested");
  });
});

describe("converged-once: the detector routes a post-convergence change to pre_approval_gate below and at the cap", () => {
  const NEVER = [PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW];
  const clean = (id, submittedAt) => ({ id, author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: PRIOR }, submittedAt });
  const fixture = (reviews) => scenario({ reviews, delta: SIGNIFICANT_CODE_DELTA });
  const files = [{ path: "scripts/loop/foo.mjs" }];

  for (const [label, reviews, root, maxCopilotRounds] of [
    ["below the cap", [clean("PRR_prior", "2026-09-22T10:00:00Z")], () => wideRoot, 5],
    ["at the cap", [clean("PRR_round1", "2026-09-22T09:00:00Z"), clean("PRR_prior", "2026-09-22T10:00:00Z")], () => capRoot, 2],
  ]) {
    it(label, async () => {
      const detected = await runDetector(fixture(reviews), { root: root(), files });
      assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
      assert.ok(detected.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
      for (const action of NEVER) assert.ok(!detected.allowedNextActions.includes(action), action);
      assert.equal(detected.carriedConvergence.source, "converged_once");
      assert.equal(detected.carriedConvergence.sourceReviewId, "PRR_prior");
      // #2437 item 6 (PR 3130 shape, "at the cap"): gate coordination and merge
      // agree a disposition record is not needed at this head. runMerge's
      // maxCopilotRounds must match the row's actual cap, or "at the cap"
      // would silently run merge below its own cap.
      assert.equal(detected.copilotBodyDispositionRequired, null);
      const merged = await runMerge(fixture(reviews), { delta: SIGNIFICANT_CODE_DELTA, maxCopilotRounds });
      assert.equal(merged.copilotDisposition, "converged_once");
      assert.equal(merged.merged, true, JSON.stringify(merged.failures));
    });
  }

  it("at the cap, PR 3130 shape: a yellow review on an earlier head with its own thread resolved and no record still converges", async () => {
    const reviews = [
      // Strictly after the draft-gate round-reset boundary (09:00:00Z) so this
      // round counts toward copilotReviewRoundCount; an equal timestamp is
      // filtered out by resolveDraftGateRoundResetMs.
      clean("PRR_round1", "2026-09-22T09:30:00Z"),
      { id: "PRR_prior", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: PRIOR }, submittedAt: "2026-09-22T10:00:00Z" },
    ];
    const threads = [thread({ isResolved: true, reviewId: "PRR_prior" })];
    const detected = await runDetector(scenario({ reviews, threads, delta: SIGNIFICANT_CODE_DELTA, gatePassedRead: {} }), { root: capRoot, files });
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.ok(detected.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    for (const action of NEVER) assert.ok(!detected.allowedNextActions.includes(action), action);
    assert.equal(detected.carriedConvergence.source, "converged_once");
    assert.equal(detected.carriedConvergence.sourceReviewId, "PRR_prior");
    assert.equal(detected.copilotBodyDispositionRequired, null);
    const merged = await runMerge(scenario({ reviews, threads, delta: SIGNIFICANT_CODE_DELTA, gatePassedRead: {} }), { threads, delta: SIGNIFICANT_CODE_DELTA, maxCopilotRounds: 2 });
    assert.equal(merged.copilotDisposition, "converged_once");
    assert.equal(merged.merged, true, JSON.stringify(merged.failures));
  });

  it("a ruleset auto-review with no formal Copilot request still routes to pre_approval_gate", async () => {
    const detected = await runDetector(fixture([clean("PRR_prior", "2026-09-22T10:00:00Z")]), { root: wideRoot, files, formallyRequested: false });
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    for (const action of NEVER) assert.ok(!detected.allowedNextActions.includes(action), action);
    assert.equal(detected.carriedConvergence.source, "converged_once");
  });

  it("the checkpoint-verdict gate-entry re-check accepts pre_approval_gate after a code change", async () => {
    const { runtime } = runtimeFor(detectorEntries(fixture([clean("PRR_prior", "2026-09-22T10:00:00Z")])), { root: wideRoot });
    const coordinationContext = await loadPrGateCoordinationContext({ repo: REPO, pr: PR }, runtime);
    assert.equal(coordinationContext.postConvergenceReviewSuppressed, true);
    const coordination = evaluatePrGateCoordination(buildCoordinationEvaluatorInput({
      coordinationContext,
      maxCopilotRounds: 5,
      draftGateConfig: resolveGateConfig({}, "draft"),
      preApprovalGateConfig: resolveGateConfig({}, "preApproval"),
      reviewMode: null,
    }));
    assert.ok(coordination.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    assert.ok(!coordination.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
  });
});

describe("converged-once: a later Copilot review wins over an earlier convergence", () => {
  const cleanOlder = { ...OLDER_REVIEW, body: "### 🟢 Approval recommended" };
  const later = (isResolved) => ({ olderReviews: [cleanOlder], priorBody: YELLOW, delta: CODE_DELTA, threads: [thread({ isResolved, reviewId: "PRR_prior" })], gatePassedRead: {} });

  it("the detector and merge refuse while the later review's thread is unresolved", async () => {
    const detected = await runDetector(scenario(later(false)), { root: wideRoot });
    assert.equal(detected.carriedConvergence, null);
    assert.ok(detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    const merged = await runMerge(scenario(later(false)), later(false));
    assert.equal(merged.merged, false);
    assert.ok(merged.failures.some((failure) => failure.precondition === "copilot_convergence"));
  });

  it("below the cap, a resolved later-review thread is not converged: the request tool requests and the detector does not open pre_approval_gate", async () => {
    const request = await runRequestTool(scenario(later(true)), { root: wideRoot });
    assert.notEqual(request.status, "suppressed_post_convergence");
    const detected = await runDetector(scenario(later(true)), { root: wideRoot });
    assert.equal(detected.carriedConvergence, null);
    assert.ok(detected.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
    const merged = await runMerge(scenario(later(true)), later(true));
    assert.equal(merged.merged, false);
  });

  it("a light-dispatched PR at the composed cap of 1 converges a fix-resolved own-thread review and routes to pre_approval_gate", async () => {
    const fixture = scenario({ priorBody: YELLOW, delta: CODE_DELTA, threads: [thread({ isResolved: true, reviewId: "PRR_prior" })], gatePassedRead: {} });
    const detected = await runDetector(fixture, { root: wideRoot, lightweight: true });
    assert.equal(detected.carriedConvergence.source, "converged_once");
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    const notLight = await runDetector(scenario({ priorBody: YELLOW, delta: CODE_DELTA, threads: [thread({ isResolved: true, reviewId: "PRR_prior" })], gatePassedRead: {} }), { root: wideRoot });
    assert.equal(notLight.carriedConvergence, null);
  });

  it("a clean current-head review does not stand over a later body-only changes-recommended review on an earlier commit for the loop and merge until a record names it", async () => {
    const currentHeadClean = { id: "PRR_head", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: HEAD }, submittedAt: "2026-09-22T09:30:00Z" };
    const laterYellow = { id: "PRR_prior", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: PRIOR }, submittedAt: "2026-09-22T10:00:00Z" };
    const shape = (dispositions) => ({ reviews: [currentHeadClean, laterYellow], delta: CODE_DELTA, dispositions, gatePassedRead: {} });

    const blocked = await runDetector(scenario(shape([])), { root: wideRoot });
    // Gate entry routes the finding to the judge (#2937); the merge below keeps the marker.
    assert.equal(blocked.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.notEqual(blocked.copilotBodyJudgeFinding, null);
    for (const action of [PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW]) {
      assert.ok(!blocked.allowedNextActions.includes(action), action);
    }
    const refused = await runMerge(scenario(shape([])), shape([]));
    assert.equal(refused.merged, false);
    assert.ok(refused.failures.some((failure) => failure.precondition === "copilot_convergence"));

    const recorded = shape([dispositionComment({ reviewId: "PRR_prior" })]);
    const opened = await runDetector(scenario(recorded), { root: wideRoot });
    assert.equal(opened.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    const merged = await runMerge(scenario(recorded), recorded);
    assert.equal(merged.merged, true, JSON.stringify(merged.failures));
  });
});

// #2437 item 5 (PR 2808 shape): below the cap, a 🟡 review on an earlier head
// whose own thread is resolved on a later head is NOT converged
// (COPILOT-STATE-CONVERGED-BELOW-CAP). Since PR 2992 the carry predicate runs
// before the --force-rerequest-review check, so the forced request must still
// request — never suppress as converged — and must agree with the detector's
// `ready_to_rerequest_review` state, whatever the flag.
describe("#2437 item 5: the forced request and the detector agree below the cap (PR 2808 shape)", () => {
  const prior2808 = (isResolved) => ({ priorBody: YELLOW, delta: CODE_DELTA, threads: [thread({ isResolved, reviewId: "PRR_prior" })], gatePassedRead: {} });

  it("its thread fixed on a later head: the detector reports ready_to_rerequest_review and the forced request returns requested", async () => {
    const fixture = scenario(prior2808(true));
    const ciRun = { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" };
    const { runChild: loopRunChild, unmatched: loopUnmatched } = strictRunChild([
      { matchByClaims: true, assertArgs: ["pr", "view", String(PR)], stdout: line({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD, statusCheckRollup: [ciRun], reviews: fixture.reviews }) },
      ...fixture.shared,
      { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${HEAD}/check-runs?per_page=100`], stdout: line({ check_runs: [ciRun] }) },
      { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${HEAD}/status?per_page=100`], stdout: line({ statuses: [] }) },
      NO_COPILOT_REQUEST_ENTRY,
    ]);
    const snapshot = await autoDetectSnapshot({ repo: REPO, pr: PR, checkpointDir }, { env: {}, ghCommand: "gh", runChild: loopRunChild, cwd: wideRoot });
    assert.deepEqual(loopUnmatched, []);
    const interpretation = interpretLoopState({ ...snapshot, ciStatus: "success" }, { maxCopilotRounds: 5 });
    assert.equal(interpretation.state, "ready_to_rerequest_review");

    const { runChild: requestRunChild, unmatched: requestUnmatched } = strictRunChild(requestEntries(fixture));
    const forced = await performCopilotReviewRequest(
      { repo: REPO, pr: PR, checkpointDir, forceRerequestReview: true },
      { env: {}, ghCommand: "gh", runChild: requestRunChild, repoRoot: wideRoot, delayImpl: async () => {} },
    );
    assert.deepEqual(requestUnmatched, []);
    assert.equal(forced.status, "requested");
    assert.notEqual(forced.status, "suppressed_post_convergence");
  });
});

// A companion edge case to item 5: at the round cap, the force-bypass check
// (`--force-rerequest-review` only opens a new round with new commits since
// the last Copilot review) still applies — the carry predicate running first
// does not remove it.
describe("#2437 item 5 companion: --force-rerequest-review at the cap with no new commits", () => {
  // Both rounds submitted after the fixture's draft_gate evidence (09:00:00Z),
  // so the draft-gate round reset (resolveDraftGateRoundResetMs) excludes
  // neither: both count toward the cap of 2.
  const round1 = { id: "PRR_round1", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: PRIOR }, submittedAt: "2026-09-22T09:30:00Z" };
  const round2Yellow = (commitOid) => ({ id: "PRR_round2", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: commitOid }, submittedAt: "2026-09-22T10:00:00Z" });

  it("the latest review already sits on the current head: the forced request returns no_changes_since_last_review", async () => {
    const fixture = scenario({ reviews: [round1, round2Yellow(HEAD)], delta: SIGNIFICANT_CODE_DELTA });
    const { runChild, unmatched } = strictRunChild(requestEntries(fixture));
    const forced = await performCopilotReviewRequest(
      { repo: REPO, pr: PR, checkpointDir, forceRerequestReview: true },
      { env: {}, ghCommand: "gh", runChild, repoRoot: capRoot, delayImpl: async () => {} },
    );
    assert.deepEqual(unmatched, []);
    assert.equal(forced.status, "no_changes_since_last_review");
  });

  it("below the cap, the latest review already sits on the current head: the forced request returns no_changes_since_last_review", async () => {
    const fixture = scenario({ reviews: [round2Yellow(HEAD)], delta: SIGNIFICANT_CODE_DELTA });
    const { runChild, unmatched } = strictRunChild(requestEntries(fixture));
    const forced = await performCopilotReviewRequest(
      { repo: REPO, pr: PR, checkpointDir, forceRerequestReview: true },
      { env: {}, ghCommand: "gh", runChild, repoRoot: wideRoot, delayImpl: async () => {} },
    );
    assert.deepEqual(unmatched, []);
    assert.equal(forced.status, "no_changes_since_last_review");
  });
});

describe("resolveCarriedConvergence converged-once predicate", () => {
  const carry = async (fixture, extra = {}) => {
    const { reviews, shared } = scenario(fixture);
    const { runtime, calls } = runtimeFor(shared);
    const result = await resolveCarriedConvergence(
      { repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { reviews }, copilotReviewRequestStatus: "none", ...extra },
      runtime,
    );
    return { result, calls };
  };

  it("carries a clean latest review across a code delta without a compare call", async () => {
    const { result, calls } = await carry({ delta: CODE_DELTA });
    assert.equal(result.carried, true);
    assert.equal(result.source, "converged_once");
    assert.equal(result.sourceReviewId, "PRR_prior");
    assert.equal(result.sourceHeadSha, PRIOR);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).includes("/compare/"))), false);
  });

  it("carries the three converged shapes: needs-a-closer-look, own resolved thread, trusted record", async () => {
    assert.equal((await carry({ priorBody: BLUE, delta: CODE_DELTA })).result.carried, true);
    assert.equal((await carry({ priorBody: YELLOW, delta: CODE_DELTA, threads: [thread({ isResolved: true, reviewId: "PRR_prior" })] })).result.carried, true);
    const recorded = (await carry({ priorBody: YELLOW, delta: CODE_DELTA, dispositions: [dispositionComment({ reviewId: "PRR_prior" })] })).result;
    assert.equal(recorded.carried, true);
    assert.equal(recorded.bodyDisposition.reviewId, "PRR_prior");
  });

  it("refuses a never-reviewed PR, an unresolved thread, a body-only finding with no record, and an outstanding request", async () => {
    const refusal = async (...args) => {
      const { result } = await carry(...args);
      assert.equal(result.carried, false);
      return result.reason;
    };
    assert.match(await refusal({ reviews: [] }), /no prior submitted Copilot review on an earlier head/);
    assert.match(await refusal({ delta: CODE_DELTA, threads: [thread({ isResolved: false })] }), /unresolved review thread\(s\) remain; carried convergence refused \(COPILOT-STATE-CARRIED-CONVERGENCE\)/);
    assert.match(await refusal({ priorBody: YELLOW, delta: CODE_DELTA }), /no trusted disposition record naming it/);
    assert.match(await refusal({ delta: CODE_DELTA }, { copilotReviewRequestStatus: "requested" }), /a Copilot review request is outstanding on the current head/);
  });

});

describe("COPILOT-STATE-CONVERGED-BELOW-CAP: below the round cap an unclean review does not converge", () => {
  const below = { copilotReviewRoundCount: 1, effectiveCap: 5 };
  const atCap = { copilotReviewRoundCount: 5, effectiveCap: 5 };
  const own = [thread({ isResolved: true, reviewId: "PRR_prior" })];
  const gatePassed = { id: 900, body: `### Gate review: \`pre_approval_gate\`\n\nGate: pre_approval_gate\nHead SHA: ${OLDER}\nVerdict: clean\nFindings: none\nNext action: merge`, user: { login: "maintainer" }, author_association: "MEMBER" };
  const carry = async (fixture, extra = {}) => {
    const { reviews, shared } = scenario({ delta: CODE_DELTA, gatePassedRead: {}, ...fixture });
    const { runtime } = runtimeFor(shared);
    return resolveCarriedConvergence({ repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { reviews }, copilotReviewRequestStatus: "none", ...extra }, runtime);
  };

  it("hasCurrentHeadCopilotReview counts the sanctioned reviewer only, not a lookalike", () => {
    const review = (login) => ({ state: "COMMENTED", author: { login }, commit: { oid: HEAD }, body: "### 🟡 Changes recommended" });
    assert.equal(hasCurrentHeadCopilotReview({ reviews: [review("copilot-fan")] }, HEAD), false);
    assert.equal(hasCurrentHeadCopilotReview({ reviews: [review("copilot-pull-request-reviewer")] }, HEAD), true);
  });

  it("the shared cap predicate: below, at the cap, a light cap of 1, and missing inputs", () => {
    assert.equal(isBelowCopilotRoundCap({ copilotReviewRoundCount: 1, effectiveCap: 2 }), true);
    assert.equal(isBelowCopilotRoundCap({ copilotReviewRoundCount: 2, effectiveCap: 2 }), false);
    assert.equal(isBelowCopilotRoundCap({ copilotReviewRoundCount: 1, effectiveCap: 1 }), false);
    assert.equal(isBelowCopilotRoundCap({ copilotReviewRoundCount: 1, effectiveCap: 0 }), false);
    assert.equal(isBelowCopilotRoundCap({}), false);
  });

  it("a review with its own resolved thread is refused below the cap, carried at the cap and with no cap inputs", async () => {
    const refused = await carry({ priorBody: YELLOW, threads: own }, below);
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /COPILOT-STATE-CONVERGED-BELOW-CAP/);
    assert.equal((await carry({ priorBody: YELLOW, threads: own }, atCap)).carried, true);
    assert.equal((await carry({ priorBody: YELLOW, threads: own })).carried, true);
  });

  it("a clean review and an operator record on a body-only review converge below the cap", async () => {
    assert.equal((await carry({}, below)).carried, true);
    assert.equal((await carry({ priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior" })] }, below)).carried, true);
  });

  it("a fix-form record does not converge a body-only review below the cap and still clears it at the cap", async () => {
    const fixed = { priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior", kind: FIX })], extraShared: FIX_AFTER_PRIOR };
    const refused = await carry(fixed, below);
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /COPILOT-STATE-CONVERGED-BELOW-CAP/);
    assert.equal((await carry(fixed, atCap)).carried, true);
  });

  it("an operator record posted after a fix record for the same review and head converges a body-only review below the cap", async () => {
    const both = { priorBody: YELLOW, dispositions: [dispositionComment({ reviewId: "PRR_prior", kind: FIX }), dispositionComment({ reviewId: "PRR_prior" })], extraShared: FIX_AFTER_PRIOR };
    const carried = await carry(both, below);
    assert.equal(carried.carried, true, carried.reason);
    assert.equal(carried.bodyDisposition.operator, true);
  });

  it("an operator record does not converge a mixed review whose thread a fix resolved below the cap", async () => {
    const mixed = { priorBody: YELLOW, threads: own, dispositions: [dispositionComment({ reviewId: "PRR_prior" })] };
    const refused = await carry(mixed, below);
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /COPILOT-STATE-CONVERGED-BELOW-CAP/);
  });

  it("AC1b: the request tool requests and the detector reports no carry for a body-only review with a fix-form record below the cap", async () => {
    const fixture = () => scenario({ priorBody: YELLOW, delta: CODE_DELTA, dispositions: [dispositionComment({ reviewId: "PRR_prior", kind: FIX })], extraShared: [...FIX_AFTER_PRIOR, ...FIX_AFTER_PRIOR], gatePassedRead: {} });
    const request = await runRequestTool(fixture(), { root: wideRoot });
    assert.equal(request.status, "requested");
    const detected = await runDetector(fixture(), { root: wideRoot });
    assert.equal(detected.carriedConvergence, null);
  });

  it("AC4b: the request tool requests and the detector routes to a re-request for a mixed review with an operator record below the cap", async () => {
    const fixture = () => scenario({ priorBody: YELLOW, delta: CODE_DELTA, threads: own, dispositions: [dispositionComment({ reviewId: "PRR_prior" })], gatePassedRead: {} });
    const request = await runRequestTool(fixture(), { root: wideRoot });
    assert.equal(request.status, "requested");
    const detected = await runDetector(fixture(), { root: wideRoot });
    assert.equal(detected.carriedConvergence, null);
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW);
  });

  it("a clean current-head review with a later own-thread yellow review on an earlier commit carries in default mode below the cap", async () => {
    const currentHeadClean = { id: "PRR_head", author: { login: COPILOT }, state: "COMMENTED", body: "", commit: { oid: HEAD }, submittedAt: "2026-09-22T09:30:00Z" };
    const laterYellow = { id: "PRR_prior", author: { login: COPILOT }, state: "COMMENTED", body: YELLOW, commit: { oid: PRIOR }, submittedAt: "2026-09-22T10:00:00Z" };
    const shape = { reviews: [currentHeadClean, laterYellow], threads: [thread({ isResolved: true, reviewId: "PRR_prior" })] };
    const merged = await runMerge(scenario(shape), shape);
    assert.equal(merged.merged, true, JSON.stringify(merged.failures));
    assert.equal((await carry(shape, below)).carried, true);
  });

  it("after a pre_approval_gate marker on the issue-comment surface, the earlier fix-resolved review still converges", async () => {
    const gatePassedRead = { issueComments: [gatePassed] };
    assert.equal((await carry({ priorBody: YELLOW, threads: own, gatePassedRead }, below)).carried, true);
  });

  it("after a pre_approval_gate marker only on the PR review surface, the earlier fix-resolved review still converges", async () => {
    const review = { id: 901, state: "COMMENTED", submitted_at: "2026-09-22T09:00:00Z", body: gatePassed.body, html_url: null };
    const gatePassedRead = { prReviews: [review] };
    assert.equal((await carry({ priorBody: YELLOW, threads: own, gatePassedRead }, below)).carried, true);
    const noMarker = await carry({ priorBody: YELLOW, threads: own, gatePassedRead: {} }, below);
    assert.equal(noMarker.carried, false);
    assert.match(noMarker.reason, /COPILOT-STATE-CONVERGED-BELOW-CAP/);
  });

  it("AC4: with a pre_approval_gate marker on an earlier head, the request tool suppresses and the detector runs the gate on a new head", async () => {
    const fixture = () => scenario({ priorBody: YELLOW, delta: CODE_DELTA, threads: own, gatePassedRead: { issueComments: [gatePassed] } });
    const request = await runRequestTool(fixture(), { root: wideRoot });
    assert.equal(request.status, "suppressed_post_convergence");
    const detected = await runDetector(fixture(), { root: wideRoot });
    assert.equal(detected.carriedConvergence.source, "converged_once");
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  });

  it("AC3b: a latest review on HEAD with its own resolved thread is not carried below the cap: the request tool requests and the detector routes to the gate", async () => {
    const onHead = (id, submittedAt) => ({ id, author: { login: COPILOT }, state: "COMMENTED", body: id === "PRR_head" ? YELLOW : "", commit: { oid: HEAD }, submittedAt });
    const reviews = [onHead("PRR_head0", "2026-09-22T10:00:00Z"), onHead("PRR_head", "2026-09-22T11:00:00Z")];
    const fixture = () => scenario({ reviews, delta: CODE_DELTA, threads: [thread({ isResolved: true, reviewId: "PRR_head" })] });
    const request = await runRequestTool(fixture(), { root: wideRoot });
    assert.equal(request.status, "requested");
    const detected = await runDetector(fixture(), { root: wideRoot });
    assert.equal(detected.carriedConvergence, null);
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  });

  it("AC3b (forced): a latest review on HEAD with its own resolved thread keeps no_changes_since_last_review and the detector routing", async () => {
    const onHead = (id, submittedAt) => ({ id, author: { login: COPILOT }, state: "COMMENTED", body: id === "PRR_head" ? YELLOW : "", commit: { oid: HEAD }, submittedAt });
    const reviews = [onHead("PRR_head0", "2026-09-22T10:00:00Z"), onHead("PRR_head", "2026-09-22T11:00:00Z")];
    const fixture = () => scenario({ reviews, delta: CODE_DELTA, threads: [thread({ isResolved: true, reviewId: "PRR_head" })] });
    const { runChild, unmatched } = strictRunChild(requestEntries(fixture()));
    const request = await performCopilotReviewRequest(
      { repo: REPO, pr: PR, forceRerequestReview: true, checkpointDir },
      { env: {}, ghCommand: "gh", runChild, repoRoot: capRoot, delayImpl: async () => {} },
    );
    assert.deepEqual(unmatched, [], "request tool made an undeclared gh call");
    assert.equal(request.status, "no_changes_since_last_review");
    const detected = await runDetector(fixture(), { root: capRoot });
    assert.equal(detected.carriedConvergence, null);
    assert.equal(detected.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  });
});

describe("the draft-gate round reset is one shared derivation (AC5)", () => {
  it("an unavailable head is no reset from the shared helper without a gate read", async () => {
    const { runChild, calls } = makeGhMock([]);
    const runtime = { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild };
    const args = { repo: REPO, pr: PR, currentHeadSha: null };
    assert.equal(await resolveDraftGateResetMs(args, runtime), null);
    assert.equal(await resolveDraftGateResetMs({ ...args, currentHeadSha: "  " }, runtime), null);
    assert.equal(calls.length, 0);
  });
});

describe("a Copilot error review is never carried (ADR 0114)", () => {
  const ERROR_BODY = "Copilot encountered an error and was unable to review this pull request. You can try again by re-requesting a review.";
  const review = (id, body, submittedAt) => ({ id, author: { login: COPILOT }, state: "COMMENTED", body, commit: { oid: PRIOR }, submittedAt });

  it("skips a later error review and returns the prior non-error review", () => {
    const reviews = [review("R_clean", "", "2026-09-22T09:00:00Z"), review("R_err", ERROR_BODY, "2026-09-22T10:00:00Z")];
    assert.equal(resolveLatestCopilotReview({ reviews }).review.id, "R_clean");
  });

  it("returns no review when every Copilot review is an error review", () => {
    assert.equal(resolveLatestCopilotReview({ reviews: [review("R_err", ERROR_BODY, "2026-09-22T10:00:00Z")] }).review, null);
  });
});

describe("a zero-file Copilot review is not clean (ADR 0237)", () => {
  const ZERO = "Copilot wasn't able to review any files in this pull request.";
  const below = { copilotReviewRoundCount: 1, effectiveCap: 5 };
  const atCap = { copilotReviewRoundCount: 5, effectiveCap: 5 };
  const carry = async (fixture, extra = {}, runtimeExtra = {}) => {
    const { reviews, shared } = scenario({ delta: CODE_DELTA, priorBody: ZERO, ...fixture });
    const { runtime } = runtimeFor(shared);
    return resolveCarriedConvergence({ repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { reviews }, copilotReviewRequestStatus: "none", ...extra }, { ...runtime, ...runtimeExtra });
  };

  it("below the cap it does not carry and the request tool re-requests", async () => {
    const refused = await carry({ gatePassedRead: {} }, below);
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /no trusted disposition record naming it/);
    const request = await runRequestTool(scenario({ priorBody: ZERO, delta: CODE_DELTA, gatePassedRead: {} }), { root: wideRoot });
    assert.equal(request.status, "requested");
  });

  it("an operator record for the current head converges it below the cap", async () => {
    const carried = await carry({ dispositions: [dispositionComment({ reviewId: "PRR_prior" })], gatePassedRead: {} }, below);
    assert.equal(carried.carried, true, carried.reason);
    assert.equal(carried.bodyDisposition.operator, true);
  });

  it("at the cap it follows the body-only path: no record refuses, a record clears", async () => {
    const refused = await carry({}, atCap);
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /body-only/);
    assert.equal((await carry({ dispositions: [dispositionComment({ reviewId: "PRR_prior" })] }, atCap)).carried, true);
  });

  it("merge refuses it without a record and merges with an operator record", async () => {
    const refused = await runMerge(scenario({ priorBody: ZERO, delta: CODE_DELTA }), { delta: CODE_DELTA });
    assert.ok(refused.failures.some((failure) => failure.precondition === "copilot_convergence"), JSON.stringify(refused));
    const dispositions = [dispositionComment({ reviewId: "PRR_prior" })];
    const merged = await runMerge(scenario({ priorBody: ZERO, delta: CODE_DELTA, dispositions }), { delta: CODE_DELTA, dispositions });
    assert.equal(merged.merged, true, JSON.stringify(merged.failures));
  });

  it("an unreadable gate-evidence read refuses with copilot_reviews_unreadable", async () => {
    const own = [thread({ isResolved: true, reviewId: "PRR_prior" })];
    const refused = await carry({ priorBody: YELLOW, threads: own, gatePassedRead: null }, below);
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /^copilot_reviews_unreadable/);
  });

  it("a failed PR-reviews read with a readable issue-comment stream refuses with copilot_reviews_unreadable", async () => {
    const own = [thread({ isResolved: true, reviewId: "PRR_prior" })];
    let unread = 0;
    const refused = await carry({ priorBody: YELLOW, threads: own, gatePassedRead: { reviewsFail: true } }, below, { onUnread: () => { unread += 1; } });
    assert.equal(refused.carried, false);
    assert.match(refused.reason, /^copilot_reviews_unreadable/);
    assert.equal(unread, 1);
  });
});
