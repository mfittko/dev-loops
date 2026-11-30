import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  COMPLETE_FIXER_DISPOSITION_ACTION,
  composeFixedInCommitBody,
  composeFixerReplyBody,
  evaluateFixerDisposition,
  FIXER_DISPOSITION_FAILED_STEP,
  FIXER_DISPOSITION_FORBIDDEN_ACTIONS,
  normalizeFixerDispositionHandoff,
  recordedSkipReason,
  siteCoverageGaps,
} from "../src/loop/fixer-disposition.mjs";
import { PR_CHECKPOINT_ACTION } from "../src/loop/pr-gate-coordination.mjs";

const SHA = "abc1234def567000000000000000000000000000";

test("a skipped input-form site passes with an operator document decision as its reason", () => {
  const items = [{ fingerprint: "fp", siteQuery: "query", acceptedForms: ["--flag"] }];
  const coverage = [{ fingerprint: "fp", returnedSites: ["--flag"], sites: [{ site: "--flag", kind: "input_form", status: "skipped", reason: "operator document decision: the flag stays undocumented" }] }];
  assert.deepEqual(siteCoverageGaps(items, coverage), []);
});

test("a skipped input-form site with an empty or FILL: reason fails and the gap names the recovery", () => {
  const items = [{ fingerprint: "fp", siteQuery: "query", acceptedForms: ["--flag"] }];
  const coverage = [{ fingerprint: "fp", returnedSites: ["--flag"], sites: [{ site: "--flag", kind: "input_form", status: "skipped", reason: "" }] }];
  const gap = 'act item fp input_form site "--flag" needs a fixed status and a test; record the site as fixed with a test, or as skipped with a reason';
  assert.deepEqual(siteCoverageGaps(items, coverage), [gap]);
  coverage[0].sites[0].reason = "FILL: reason";
  assert.deepEqual(siteCoverageGaps(items, coverage), [gap]);
  coverage[0].sites = [];
  assert.match(siteCoverageGaps(items, coverage)[0], /no input_form/);
});

// ---------------------------------------------------------------------------
// normalizeFixerDispositionHandoff — AC row 1 (schema validation)
// ---------------------------------------------------------------------------

test("normalizeFixerDispositionHandoff throws on missing headSha", () => {
  assert.throws(() => normalizeFixerDispositionHandoff({ dispositions: [] }), /missing headSha/);
});

test("normalizeFixerDispositionHandoff throws on missing threadId", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: [{ fixingCommitSha: SHA, disposition: "tackled" }] }),
    /missing threadId/,
  );
});

test("normalizeFixerDispositionHandoff throws on missing fixingCommitSha", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: [{ threadId: "PRRT_T1", disposition: "tackled" }] }),
    /missing fixingCommitSha/,
  );
});

test("normalizeFixerDispositionHandoff throws on missing disposition", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA }] }),
    /missing disposition/,
  );
});

test("normalizeFixerDispositionHandoff throws when dispositions is not an array (string)", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: "nope" }),
    /dispositions must be an array/,
  );
});

test("normalizeFixerDispositionHandoff throws when dispositions is not an array (object)", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: {} }),
    /dispositions must be an array/,
  );
});

test("normalizeFixerDispositionHandoff treats absent dispositions as legitimately empty", () => {
  const normalized = normalizeFixerDispositionHandoff({ headSha: SHA });
  assert.deepEqual(normalized.dispositions, []);
});

test("normalizeFixerDispositionHandoff throws on an unrecognized disposition value (typo)", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({
      headSha: SHA,
      dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tacled" }],
    }),
    /unrecognized disposition: tacled/,
  );
});

test("normalizeFixerDispositionHandoff throws on duplicate threadId", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({
      headSha: SHA,
      dispositions: [
        { threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tackled" },
        { threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tackled" },
      ],
    }),
    /duplicate threadId: PRRT_T1/,
  );
});

test("distinct roots sharing a fingerprint stay distinct through normalization and evaluation", () => {
  const handoff = normalizeFixerDispositionHandoff({
    headSha: SHA,
    dispositions: [
      { threadId: "PRRT_T1", fingerprint: "fp1", fixingCommitSha: SHA, disposition: "tackled" },
      { threadId: "PRRT_T2", fingerprint: "fp1", fixingCommitSha: SHA, disposition: "tackled" },
    ],
  });
  assert.equal(handoff.dispositions.length, 2);
  const result = evaluateFixerDisposition({ handoff, containment: { [SHA]: true }, liveThreads: [
    { threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] },
    { threadId: "PRRT_T2", isResolved: false, replyBodies: [`Fixed in commit ${SHA}.`] },
  ] });
  assert.deepEqual(result.incomplete.map(({ threadId, failedStep }) => [threadId, failedStep]), [["PRRT_T2", "not_resolved"]]);
});

test("normalizeFixerDispositionHandoff accepts a well-formed handoff", () => {
  const normalized = normalizeFixerDispositionHandoff({
    headSha: ` ${SHA} `,
    dispositions: [
      { threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "TACKLED", validation: "unit tests pass" },
      { threadId: "PRRT_T2", fixingCommitSha: SHA, disposition: "deferred" },
    ],
  });
  assert.equal(normalized.headSha, SHA);
  assert.equal(normalized.dispositions.length, 2);
  assert.equal(normalized.dispositions[0].disposition, "tackled");
  assert.equal(normalized.dispositions[0].validation, "unit tests pass");
  assert.equal(normalized.dispositions[1].fingerprint, null);
});

// ---------------------------------------------------------------------------
// evaluateFixerDisposition — happy path (AC row 3) + containment (AC row 2)
// ---------------------------------------------------------------------------

function tackledHandoff(overrides = {}) {
  return normalizeFixerDispositionHandoff({
    headSha: SHA,
    dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tackled", ...overrides }],
  });
}

test("evaluateFixerDisposition: ok when contained, replied, and resolved", () => {
  const result = evaluateFixerDisposition({
    handoff: tackledHandoff(),
    liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] }],
    containment: { [SHA]: true },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.incomplete, []);
  assert.deepEqual(result.forbiddenActions, []);
  assert.equal(result.nextAction, null);
});

test("evaluateFixerDisposition: uncontained commit cannot authorize resolution (AC row 2)", () => {
  const result = evaluateFixerDisposition({
    handoff: tackledHandoff(),
    liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] }],
    containment: { [SHA]: false },
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete.length, 1);
  assert.equal(result.incomplete[0].failedStep, FIXER_DISPOSITION_FAILED_STEP.COMMIT_NOT_CONTAINED);
});

test("evaluateFixerDisposition: missing containment fact (unknown SHA) fails closed, same as uncontained", () => {
  const result = evaluateFixerDisposition({
    handoff: tackledHandoff(),
    liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] }],
    containment: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete[0].failedStep, FIXER_DISPOSITION_FAILED_STEP.COMMIT_NOT_CONTAINED);
});

test("evaluateFixerDisposition: reply missing even though resolved (bogus/uncontained-evidence style gap)", () => {
  const result = evaluateFixerDisposition({
    handoff: tackledHandoff(),
    liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [] }],
    containment: { [SHA]: true },
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete[0].failedStep, FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING);
});

test("evaluateFixerDisposition: replied but not resolved", () => {
  const result = evaluateFixerDisposition({
    handoff: tackledHandoff(),
    liveThreads: [{ threadId: "PRRT_T1", isResolved: false, replyBodies: [`Fixed in commit ${SHA}.`] }],
    containment: { [SHA]: true },
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete[0].failedStep, FIXER_DISPOSITION_FAILED_STEP.NOT_RESOLVED);
});

// ---------------------------------------------------------------------------
// AC row 4 — fires even when unresolvedThreadCount reads 0 (bogus evidence)
// ---------------------------------------------------------------------------

test("evaluateFixerDisposition blocks even when the live thread already reads isResolved:true but with no matching evidence", () => {
  // Live GitHub state shows the thread resolved (unresolvedThreadCount would
  // read 0 from the caller's perspective) but the reply never carried the
  // claimed commit's evidence — the ledger's claim is simply wrong.
  const result = evaluateFixerDisposition({
    handoff: tackledHandoff(),
    liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: ["Acknowledged, will look into it."] }],
    containment: { [SHA]: true },
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete[0].failedStep, FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING);
  assert.ok(result.forbiddenActions.includes("request_copilot_review"));
  assert.ok(result.forbiddenActions.includes("rerequest_copilot_review"));
});

test("evaluateFixerDisposition: missing_from_handoff when a live thread is claimed tackled but absent from the handoff", () => {
  const result = evaluateFixerDisposition({
    handoff: normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: [] }),
    liveThreads: [{ threadId: "PRRT_T9", isResolved: false, replyBodies: [], claimedTackled: true }],
    containment: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete[0].threadId, "PRRT_T9");
  assert.equal(result.incomplete[0].expectedCommit, null);
  assert.equal(result.incomplete[0].failedStep, FIXER_DISPOSITION_FAILED_STEP.MISSING_FROM_HANDOFF);
});

// ---------------------------------------------------------------------------
// AC row 6 — unrelated threads are preserved (never evaluated/resolved)
// ---------------------------------------------------------------------------

test("evaluateFixerDisposition never touches untackled/deferred/rejected/foreign/newly-arrived threads", () => {
  const handoff = normalizeFixerDispositionHandoff({
    headSha: SHA,
    dispositions: [
      { threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tackled" },
      { threadId: "PRRT_T2", fixingCommitSha: SHA, disposition: "deferred" },
      { threadId: "PRRT_T3", fixingCommitSha: SHA, disposition: "rejected" },
    ],
  });
  const result = evaluateFixerDisposition({
    handoff,
    liveThreads: [
      { threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] },
      // T2/T3 stay unresolved with no reply evidence at all — must NOT surface
      // as incomplete since they were never claimed tackled.
      { threadId: "PRRT_T2", isResolved: false, replyBodies: [] },
      { threadId: "PRRT_T3", isResolved: false, replyBodies: [] },
      // A brand-new thread that arrived after the fixer push, with no
      // handoff entry at all and no out-of-band claim either.
      { threadId: "PRRT_new", isResolved: false, replyBodies: [] },
    ],
    containment: { [SHA]: true },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.incomplete, []);
});

// ---------------------------------------------------------------------------
// AC row 8 — operator visibility: names every incomplete thread/commit/step
// ---------------------------------------------------------------------------

test("evaluateFixerDisposition names every incomplete thread, its expected commit, and its failed step in reason", () => {
  const handoff = normalizeFixerDispositionHandoff({
    headSha: SHA,
    dispositions: [
      { threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tackled" },
      { threadId: "PRRT_T2", fixingCommitSha: "0000000deadbeef0000000000000000000000000", disposition: "tackled" },
    ],
  });
  const result = evaluateFixerDisposition({
    handoff,
    liveThreads: [
      { threadId: "PRRT_T1", isResolved: false, replyBodies: [`Fixed in commit ${SHA}.`] },
      { threadId: "PRRT_T2", isResolved: false, replyBodies: [] },
    ],
    containment: { [SHA]: true, "0000000deadbeef0000000000000000000000000": false },
  });
  assert.equal(result.ok, false);
  assert.equal(result.incomplete.length, 2);
  assert.equal(result.nextAction, COMPLETE_FIXER_DISPOSITION_ACTION);
  assert.match(result.reason, /thread PRRT_T1 \(expected commit abc1234def567000000000000000000000000000, failed step: not_resolved\)/);
  assert.match(result.reason, /thread PRRT_T2 \(expected commit 0000000deadbeef0000000000000000000000000, failed step: commit_not_contained\)/);
  assert.match(result.reason, new RegExp(`only legal next action is ${COMPLETE_FIXER_DISPOSITION_ACTION}`));
});

// ---------------------------------------------------------------------------
// evaluateFixerDisposition always re-validates via normalizeFixerDispositionHandoff
// — no "already an array" fast-path bypass of schema+enum validation.
// ---------------------------------------------------------------------------

test("evaluateFixerDisposition throws on a malformed array-bearing handoff instead of silently evaluating it", () => {
  // dispositions is already an array (the old fast-path condition) but one
  // entry carries an unrecognized disposition value — must still throw via
  // normalizeFixerDispositionHandoff rather than pass through unvalidated.
  const malformedHandoff = {
    headSha: SHA,
    dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "not-a-real-disposition" }],
  };
  assert.throws(
    () => evaluateFixerDisposition({
      handoff: malformedHandoff,
      liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] }],
      containment: { [SHA]: true },
    }),
    /unrecognized disposition: not-a-real-disposition/,
  );
});

// ---------------------------------------------------------------------------
// AC row 9 — cross-harness: the shared decision has no I/O and no side effects
// ---------------------------------------------------------------------------

test("evaluateFixerDisposition is pure: identical input always yields identical output, no mutation", () => {
  const handoff = tackledHandoff();
  const liveThreads = [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] }];
  const containment = { [SHA]: true };
  const first = evaluateFixerDisposition({ handoff, liveThreads, containment });
  const second = evaluateFixerDisposition({ handoff, liveThreads, containment });
  assert.deepEqual(first, second);
  // Inputs were not mutated by the evaluator.
  assert.equal(liveThreads[0].isResolved, true);
  assert.equal(containment[SHA], true);
});

// ---------------------------------------------------------------------------
// forbidden-action token drift guard: fixer-disposition.mjs's literal tokens
// must equal pr-gate-coordination.mjs's PR_CHECKPOINT_ACTION values (no
// circular import between the two, so this test is the single source of
// truth that keeps them from silently drifting apart).
// ---------------------------------------------------------------------------

test("FIXER_DISPOSITION_FORBIDDEN_ACTIONS tokens match PR_CHECKPOINT_ACTION values", () => {
  const knownActionValues = new Set(Object.values(PR_CHECKPOINT_ACTION));
  for (const token of FIXER_DISPOSITION_FORBIDDEN_ACTIONS) {
    assert.ok(knownActionValues.has(token), `${token} is not a known PR_CHECKPOINT_ACTION value`);
  }
});

test("COMPLETE_FIXER_DISPOSITION_ACTION matches PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION", () => {
  assert.equal(COMPLETE_FIXER_DISPOSITION_ACTION, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
});

test("normalizeFixerDispositionHandoff refuses a threadId that is not a review-thread node id", () => {
  for (const threadId of ["none", "abc", SHA, "none:0123abcd"]) {
    assert.throws(
      () => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: [{ threadId, fixingCommitSha: SHA, disposition: "tackled" }] }),
      /not a review-thread node id/,
    );
  }
});

test("normalizeFixerDispositionHandoff refuses an unedited FILL: noSitesReason", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, siteCoverage: [{ fingerprint: "fp", noSitesReason: "FILL: run the siteQuery" }] }),
    /unedited skeleton placeholder/,
  );
});

test("normalizeFixerDispositionHandoff keeps empty and padded input_form sites verbatim", () => {
  const sites = ["", " 12 "].map((site) => ({ site, kind: "input_form", status: "fixed", test: "form test" }));
  const handoff = normalizeFixerDispositionHandoff({ headSha: SHA, siteCoverage: [{ fingerprint: "fp", returnedSites: ["", " 12 "], sites }] });
  assert.deepEqual(handoff.siteCoverage[0].sites.map((s) => s.site), ["", " 12 "]);
  assert.deepEqual(handoff.siteCoverage[0].returnedSites, ["", " 12 "]);
});

test("normalizeFixerDispositionHandoff refuses a count-valued returnedSites and quotes the expected shape", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff({ headSha: SHA, siteCoverage: [{ fingerprint: "fp", returnedSites: 3, sites: 3 }] }),
    /not counts; expected returnedSites: \["<site>", \.\.\.\] and sites: \[\{ "site": "<site>", "status": "fixed"\|"skipped"/,
  );
});

test("recordedSkipReason matches an input_form site verbatim and never borrows a trimmed sibling", () => {
  const skipped = (site, kind) => ({ site, status: "skipped", reason: `reason ${JSON.stringify(site)}`, ...(kind ? { kind } : {}) });
  const padded = [{ fingerprint: "fp", sites: [skipped(" 12 ", "input_form")] }];
  assert.equal(recordedSkipReason(padded, "fp", " 12 "), 'reason " 12 "');
  assert.equal(recordedSkipReason(padded, "fp", "12"), null);
  const trimmedOnly = [{ fingerprint: "fp", sites: [skipped("12", "input_form")] }];
  assert.equal(recordedSkipReason(trimmedOnly, "fp", " 12 "), null);
  const location = [{ fingerprint: "fp", sites: [skipped("src/a.mjs")] }];
  assert.equal(recordedSkipReason(location, "fp", " src/a.mjs "), 'reason "src/a.mjs"');
  const both = [{ fingerprint: "fp", sites: [skipped("12"), skipped(" 12 ", "input_form")] }];
  assert.equal(recordedSkipReason(both, "fp", " 12 "), 'reason " 12 "');
  const fixedForm = [{ fingerprint: "fp", sites: [{ site: " src/a.mjs ", kind: "input_form", status: "fixed", test: "t" }, skipped("src/a.mjs")] }];
  assert.equal(recordedSkipReason(fixedForm, "fp", " src/a.mjs "), null);
});

test("normalizeFixerDispositionHandoff keeps the empty-site relaxation confined to input_form", () => {
  const handoff = (entry) => () => normalizeFixerDispositionHandoff({ headSha: SHA, siteCoverage: [{ fingerprint: "fp", ...entry }] });
  assert.throws(handoff({ returnedSites: [""], sites: [{ site: "", status: "fixed" }] }), /needs a site/);
  assert.throws(handoff({ returnedSites: [""], sites: [{ site: "x", status: "fixed" }] }), /non-empty strings/);
  assert.throws(handoff({ returnedSites: [""] }), /non-empty strings/);
  const dup = { kind: "input_form", status: "fixed", test: "t" };
  assert.throws(handoff({ sites: [{ site: "", ...dup }, { site: "", ...dup }] }), /records site "" more than once/);
});

// ---------------------------------------------------------------------------
// review-body entries (reviewId) and the resolved-thread full-SHA rule
// ---------------------------------------------------------------------------

const FULL = "c".repeat(40);
const reviewEntry = (over = {}) => ({ reviewId: "PRR_R1", fixingCommitSha: FULL, disposition: "tackled", ...over });

test("normalizeFixerDispositionHandoff accepts a reviewId entry and refuses both ids, neither id, a duplicate reviewId and a short SHA", () => {
  const handoff = (...dispositions) => () => normalizeFixerDispositionHandoff({ headSha: FULL, dispositions });
  assert.equal(handoff(reviewEntry())().dispositions[0].reviewId, "PRR_R1");
  assert.equal(handoff(reviewEntry())().dispositions[0].threadId, undefined);
  assert.throws(handoff(reviewEntry({ threadId: "PRRT_T1" })), /both threadId and reviewId/);
  assert.throws(handoff({ fixingCommitSha: FULL, disposition: "tackled" }), /missing threadId \(or reviewId/);
  assert.throws(handoff(reviewEntry(), reviewEntry()), /duplicate reviewId: PRR_R1/);
  assert.throws(handoff(reviewEntry({ fixingCommitSha: "ccccccc" })), /full 40-character SHA/);
  assert.throws(handoff(reviewEntry({ reviewId: "PRRT_T1" })), /not a review node id/);
  assert.throws(handoff(reviewEntry({ fixingCommitSha: [FULL] })), /full 40-character SHA/);
});

test("a tackled thread entry needs the full 40-character SHA; a short SHA never reaches the evaluator", () => {
  const entry = (over) => ({ threadId: "PRRT_T1", fixingCommitSha: FULL, disposition: "tackled", ...over });
  const normalize = (over) => () => normalizeFixerDispositionHandoff({ headSha: FULL, dispositions: [entry(over)] });
  assert.throws(normalize({ fixingCommitSha: "ccccccc" }), /thread PRRT_T1 needs fixingCommitSha as the full 40-character SHA/);
  assert.equal(normalize({ fixingCommitSha: FULL })().dispositions[0].fixingCommitSha, FULL);
  assert.equal(normalize({ fixingCommitSha: "ccccccc", disposition: "deferred" })().dispositions[0].disposition, "deferred");
});

test("evaluateFixerDisposition reports commit_not_contained, then reply_missing, for a tackled reviewId entry and never not_resolved", () => {
  const handoff = { headSha: FULL, dispositions: [reviewEntry()] };
  const steps = (params) => evaluateFixerDisposition({ handoff, ...params }).incomplete.map((e) => [e.reviewId, e.failedStep]);
  assert.deepEqual(steps({ containment: {}, liveReviews: [{ reviewId: "PRR_R1", markerCommits: [FULL] }] }), [["PRR_R1", FIXER_DISPOSITION_FAILED_STEP.COMMIT_NOT_CONTAINED]]);
  assert.deepEqual(steps({ containment: { [FULL]: true } }), [["PRR_R1", FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING]]);
  assert.deepEqual(steps({ containment: { [FULL]: true }, liveReviews: [{ reviewId: "PRR_R1", markerCommits: ["d".repeat(40)] }] }), [["PRR_R1", FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING]]);
  const done = evaluateFixerDisposition({ handoff, containment: { [FULL]: true }, liveReviews: [{ reviewId: "PRR_R1", markerCommits: [FULL] }] });
  assert.equal(done.ok, true);
});

test("a resolved thread completes with a full-SHA reply and fails resolved_short_sha_reply with a short-SHA reply", () => {
  const handoff = { headSha: FULL, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: FULL, disposition: "tackled" }] };
  const run = (body, isResolved = true) => evaluateFixerDisposition({ handoff, containment: { [FULL]: true }, liveThreads: [{ threadId: "PRRT_T1", isResolved, replyBodies: [body] }] });
  assert.equal(run(`Fixed in commit ${FULL}.`).ok, true);
  const short = run("Fixed in commit ccccccc.");
  assert.deepEqual(short.incomplete.map((e) => e.failedStep), [FIXER_DISPOSITION_FAILED_STEP.RESOLVED_SHORT_SHA_REPLY]);
  assert.match(short.reason, /unresolve-review-thread\.mjs/);
  // An unresolved thread keeps reply_missing: the verifier posts the full-SHA reply itself.
  assert.deepEqual(run("Fixed in commit ccccccc.", false).incomplete.map((e) => e.failedStep), [FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING]);
});

test("partially_fixed needs the full SHA and a replyNote; replyNote is carried; a blank note throws", () => {
  const entry = (over) => ({ headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "partially_fixed", replyNote: " the retry ", ...over }] });
  assert.equal(normalizeFixerDispositionHandoff(entry()).dispositions[0].replyNote, "the retry");
  assert.throws(() => normalizeFixerDispositionHandoff(entry({ replyNote: undefined })), /needs a replyNote/);
  assert.throws(() => normalizeFixerDispositionHandoff(entry({ fixingCommitSha: "abc1234" })), /40-character/);
  assert.throws(() => normalizeFixerDispositionHandoff(entry({ disposition: "deferred", replyNote: "  " })), /replyNote must be a non-empty string/);
});

test("evaluate: partially_fixed is checked like tackled; a noted deferred or rejected entry needs its composed reply and a resolved thread", () => {
  const handoff = (disposition, replyNote) => ({ headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition, ...(replyNote ? { replyNote } : {}) }] });
  const steps = (result) => result.incomplete.map((e) => [e.failedStep, e.expectedCommit]);
  const partial = handoff("partially_fixed", "the retry");
  assert.deepEqual(steps(evaluateFixerDisposition({ handoff: partial, liveThreads: [], containment: {} })), [[FIXER_DISPOSITION_FAILED_STEP.COMMIT_NOT_CONTAINED, SHA]]);
  assert.deepEqual(steps(evaluateFixerDisposition({ handoff: partial, liveThreads: [{ threadId: "PRRT_T1", isResolved: false, replyBodies: [] }], containment: { [SHA]: true } })), [[FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING, SHA]]);
  assert.equal(evaluateFixerDisposition({ handoff: partial, liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [composeFixerReplyBody(partial.dispositions[0])] }], containment: { [SHA]: true } }).ok, true);
  for (const [kind, body] of [["deferred", "Deferred, no code change in this PR: why"], ["rejected", "Not changed: why"]]) {
    const noted = handoff(kind, "why");
    assert.deepEqual(steps(evaluateFixerDisposition({ handoff: noted, liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: ["Fixed in commit x"] }] })), [[FIXER_DISPOSITION_FAILED_STEP.RESOLVED_NOTE_REPLY_MISSING, null]]);
    assert.deepEqual(steps(evaluateFixerDisposition({ handoff: noted, liveThreads: [{ threadId: "PRRT_T1", isResolved: false, replyBodies: [body] }] })), [[FIXER_DISPOSITION_FAILED_STEP.NOT_RESOLVED, null]]);
    assert.equal(evaluateFixerDisposition({ handoff: noted, liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [body] }] }).ok, true);
    assert.equal(evaluateFixerDisposition({ handoff: handoff(kind), liveThreads: [] }).ok, true, "no note keeps today's behavior");
  }
});

test("evaluate: a resolved noted partially_fixed thread with only a bare Fixed in commit reply reports resolved_note_reply_missing", () => {
  const handoff = { headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "partially_fixed", replyNote: "the retry" }] };
  const result = evaluateFixerDisposition({ handoff, liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [`Fixed in commit ${SHA}.`] }], containment: { [SHA]: true } });
  assert.deepEqual(result.incomplete.map((e) => e.failedStep), [FIXER_DISPOSITION_FAILED_STEP.RESOLVED_NOTE_REPLY_MISSING]);
  assert.match(result.reason, /unresolve-review-thread\.mjs/);
});

test("composeFixerReplyBody composes the four bodies; only a tackled entry gets a Fixed in commit body", () => {
  const entry = (disposition, replyNote) => ({ disposition, fixingCommitSha: SHA, ...(replyNote ? { replyNote } : {}) });
  assert.equal(composeFixerReplyBody(entry("tackled")), `Fixed in commit ${SHA}.`);
  assert.equal(composeFixerReplyBody(entry("tackled", "n")), `Fixed in commit ${SHA}. n`);
  assert.equal(composeFixerReplyBody(entry("partially_fixed", "n")), `Partially fixed in commit ${SHA}. Not done: n`);
  assert.equal(composeFixerReplyBody(entry("deferred", "n")), "Deferred, no code change in this PR: n");
  assert.equal(composeFixerReplyBody(entry("rejected", "n")), "Not changed: n");
  assert.equal(composeFixerReplyBody(entry("deferred")), null);
  for (const kind of ["partially_fixed", "deferred", "rejected"]) assert.doesNotMatch(composeFixerReplyBody(entry(kind, "n")), /Fixed in commit/);
  for (const kind of ["partially_fixed", "deferred", "rejected"]) assert.throws(() => composeFixedInCommitBody(entry(kind, "n")), /tackled entry only/);
});

test("evaluate: a noted deferred thread resolved without its composed reply fails with the named step and its unresolve remedy", () => {
  const handoff = { headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "deferred", replyNote: "why" }] };
  const result = evaluateFixerDisposition({ handoff, liveThreads: [{ threadId: "PRRT_T1", isResolved: true, replyBodies: [] }] });
  assert.deepEqual(result.incomplete.map((e) => e.failedStep), [FIXER_DISPOSITION_FAILED_STEP.RESOLVED_NOTE_REPLY_MISSING]);
  assert.match(result.reason, /unresolve-review-thread\.mjs/);
  const open = evaluateFixerDisposition({ handoff, liveThreads: [{ threadId: "PRRT_T1", isResolved: false, replyBodies: [] }] });
  assert.deepEqual(open.incomplete.map((e) => e.failedStep), [FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING]);
});

test("normalize: a replyNote is sanitized, capped at 500 characters and refused when the reply writer would refuse or alter it", () => {
  const note = (replyNote) => normalizeFixerDispositionHandoff({ headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "deferred", replyNote }] });
  assert.equal(note("a\n<b>").dispositions[0].replyNote, "a b");
  assert.throws(() => note("x".repeat(501)), /over 500 characters/);
  assert.throws(() => note("see #123"), /issue\/PR id/);
  assert.throws(() => note("ask @copilot to retry"), /summon token/);
  assert.throws(() => note("~~~ ask @copilot to retry"), /summon token/);
});

test("normalize: a review-body entry refuses partially_fixed and a replyNote, and accepts tackled, deferred and rejected", () => {
  const review = (over) => ({ headSha: SHA, dispositions: [{ reviewId: "PRR_x", fixingCommitSha: SHA, disposition: "tackled", ...over }] });
  for (const disposition of ["tackled", "deferred", "rejected"]) assert.equal(normalizeFixerDispositionHandoff(review({ disposition })).dispositions[0].disposition, disposition);
  assert.throws(() => normalizeFixerDispositionHandoff(review({ disposition: "partially_fixed" })), /unrecognized disposition/);
  assert.throws(() => normalizeFixerDispositionHandoff(review({ replyNote: "x" })), /takes none/);
});

test("evaluate: a prior bare Fixed reply does not satisfy a noted partially_fixed entry", () => {
  const handoff = { headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "partially_fixed", replyNote: "the retry" }] };
  const live = (replyBodies) => [{ threadId: "PRRT_T1", isResolved: false, replyBodies }];
  const steps = (replyBodies) => evaluateFixerDisposition({ handoff, liveThreads: live(replyBodies), containment: { [SHA]: true } }).incomplete.map((e) => e.failedStep);
  assert.deepEqual(steps([`Fixed in commit ${SHA}.`]), [FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING]);
  assert.deepEqual(steps([composeFixerReplyBody(handoff.dispositions[0])]), [FIXER_DISPOSITION_FAILED_STEP.NOT_RESOLVED]);
});

test("recordedSkipReason: a residue with no site is skipped only by the record's sitelessSkipReason (issue 3364)", () => {
  const records = [{ fingerprint: "fp", sites: [{ site: "a.mjs", status: "skipped", reason: "code reason", kind: "location" }], noSitesReason: "query empty", sitelessSkipReason: "body item" }, { fingerprint: "other", noSitesReason: "query empty", sites: [] }];
  assert.equal(recordedSkipReason(records, "fp", null), "body item");
  assert.equal(recordedSkipReason(records, "other", null), null);
  assert.equal(recordedSkipReason(records, "missing", undefined), null);
});

// Site coverage cases kept from the deleted remediation-site-coverage test (the non-delta ones).
const SIBLINGS = ["src/a.mjs:guard", "src/b.mjs:guard", "src/c.mjs:guard"];
const actEntry = (over = {}) => ({ fingerprint: "fp1", angle: "correctness", severity: "high", file: "src/a.mjs", judgeDisposition: "act", siteQuery: "git grep -n 'catch' -- src/*.mjs", ...over });
const siteHandoff = (over) => ({ headSha: SHA, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: SHA, disposition: "tackled", ...over }] });
const record = (items) => normalizeFixerDispositionHandoff({ headSha: SHA, siteCoverage: items }).siteCoverage;
const coverageItem = (over = {}) => ({ fingerprint: "fp1", returnedSites: SIBLINGS, sites: SIBLINGS.map((site) => ({ site, status: "fixed" })), ...over });

test("a returned site that is neither fixed nor skipped with a reason fails the disposition", () => {
  assert.throws(
    () => normalizeFixerDispositionHandoff(siteHandoff({ returnedSites: SIBLINGS, sites: SIBLINGS.slice(0, 2).map((site) => ({ site, status: "fixed" })) })),
    /leaves returned site src\/c\.mjs:guard neither fixed nor skipped/,
  );
  assert.throws(
    () => normalizeFixerDispositionHandoff(siteHandoff({ returnedSites: SIBLINGS, sites: [...SIBLINGS.slice(0, 2).map((site) => ({ site, status: "fixed" })), { site: SIBLINGS[2], status: "skipped" }] })),
    /records no skip reason/,
  );
});

test("a skipped site with a reason is accepted", () => {
  const normalized = normalizeFixerDispositionHandoff(siteHandoff({
    returnedSites: SIBLINGS,
    sites: [...SIBLINGS.slice(0, 2).map((site) => ({ site, status: "fixed" })), { site: SIBLINGS[2], status: "skipped", reason: "generated file; the generator owns it" }],
  }));
  assert.equal(normalized.dispositions[0].sites[2].reason, "generated file; the generator owns it");
});

test("a matcher fix names one test per listed input form", () => {
  const forms = ["--ref x", "--ref=x", "prose mention"];
  assert.throws(
    () => normalizeFixerDispositionHandoff(siteHandoff({ returnedSites: forms, sites: forms.map((site) => ({ site, status: "fixed", kind: "input_form" })) })),
    /names no test/,
  );
  const ok = normalizeFixerDispositionHandoff(siteHandoff({ returnedSites: forms, sites: forms.map((site, i) => ({ site, status: "fixed", kind: "input_form", test: `t${i}` })) }));
  assert.equal(ok.dispositions[0].sites.length, 3);
});

test("a handback carries site coverage for a threadless act item", () => {
  assert.equal(record([coverageItem()])[0].sites.length, 3);
  assert.deepEqual(siteCoverageGaps([actEntry()], record([coverageItem()])), []);
  assert.throws(() => record([coverageItem({ sites: [] })]), /neither fixed nor skipped/);
  assert.throws(() => record([coverageItem(), coverageItem()]), /duplicate fingerprint/);
});

test("an act item with a site query and no record, or no returned sites, is a gap", () => {
  assert.deepEqual(siteCoverageGaps([actEntry()], undefined), ["act item fp1 has a site query and no site coverage record"]);
  assert.match(siteCoverageGaps([actEntry()], record([coverageItem({ returnedSites: [], sites: [] })]))[0], /no returned sites/);
  assert.deepEqual(siteCoverageGaps([{ ...actEntry(), siteQuery: undefined }], []), []);
});

test("a matcher act item needs one input_form site per accepted and rejected form", () => {
  const matcher = actEntry({ acceptedForms: ["--ref x", "--ref=x"], rejectedForms: ["prose mention"] });
  const sites = [{ site: "--ref x", status: "fixed", kind: "input_form", test: "t1" }, { site: "--ref=x", status: "fixed", kind: "input_form", test: "t2" }];
  const partial = record([coverageItem({ returnedSites: ["--ref x", "--ref=x"], sites })]);
  assert.deepEqual(siteCoverageGaps([matcher], partial), ['act item fp1 records no input_form site for form "prose mention"']);
  const full = record([coverageItem({ returnedSites: [...sites.map((s) => s.site), "prose mention"], sites: [...sites, { site: "prose mention", status: "skipped", kind: "input_form", reason: "prose is never a flag" }] })]);
  assert.deepEqual(siteCoverageGaps([matcher], full), []);
});

test("ruleCitations are normalized and must be registered rule IDs when the registry is supplied", () => {
  const [normalized] = normalizeFixerDispositionHandoff(siteHandoff({ ruleCitations: ["LOCAL-COMMENT-DISCIPLINE"] })).dispositions;
  assert.deepEqual(normalized.ruleCitations, ["LOCAL-COMMENT-DISCIPLINE"]);
  assert.throws(() => normalizeFixerDispositionHandoff(siteHandoff({ ruleCitations: ["not a rule id"] })), /ruleCitations/);
  const ruleIds = new Set(["LOCAL-COMMENT-DISCIPLINE"]);
  const withCitation = (id) => ({ headSha: SHA, siteCoverage: [coverageItem({ ruleCitations: [id] })] });
  assert.doesNotThrow(() => normalizeFixerDispositionHandoff(withCitation("LOCAL-COMMENT-DISCIPLINE"), { ruleIds }));
  assert.throws(() => normalizeFixerDispositionHandoff(withCitation("NO-SUCH-RULE"), { ruleIds }), /does not register: NO-SUCH-RULE/);
});

test("an empty site query result needs a noSitesReason", () => {
  const empty = { returnedSites: [], sites: [] };
  assert.match(siteCoverageGaps([actEntry()], record([coverageItem(empty)]))[0], /no noSitesReason/);
  assert.deepEqual(siteCoverageGaps([actEntry()], record([coverageItem({ ...empty, noSitesReason: "the query returned nothing at the head" })])), []);
  assert.throws(() => record([coverageItem({ ...empty, noSitesReason: " " })]), /noSitesReason must be a non-empty string/);
});

test("a doc_lag item needs a fixed or skipped site for every stated surface", () => {
  const item = actEntry({ statedSurfaces: ["JSDoc", "changes fragment"] });
  const partial = record([coverageItem({ returnedSites: ["JSDoc"], sites: [{ site: "JSDoc", status: "fixed" }] })]);
  assert.deepEqual(siteCoverageGaps([item], partial), ['act item fp1 records no fixed or skipped site for stated surface "changes fragment"']);
  const full = record([coverageItem({ returnedSites: ["JSDoc", "changes fragment"], sites: [{ site: "JSDoc", status: "fixed" }, { site: "changes fragment", status: "skipped", reason: "no fragment for this change" }] })]);
  assert.deepEqual(siteCoverageGaps([item], full), []);
});
