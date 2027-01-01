import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  mergeHeadScopedCiStatuses,
  normalizeStatusCheckRollupStatus,
  summarizeHeadScopedCheckRunsSignal,
  normalizeHeadScopedCommitStatus,
  normalizeHeadScopedCiContract,
  deriveLoopCiStatusFromRollup,
  partitionEntriesByCheckName,
  resolveNamedContextState,
  classifyBenignGateEvidenceUnstable,
  LOOP_DERIVED_CI_CHECK_NAME,
  LOOP_DERIVED_CI_CHECK_NAMES,
  selectCountedCheckEntries,
} from "../src/loop/copilot-ci-status.mjs";

// ---- replaced workflow runs: one row per case, each read in both entry shapes ----
const wfRun = (over = {}) => ({ id: 10, workflow_id: 1, name: "CI", event: "pull_request", run_number: 1, status: "completed", conclusion: "cancelled", ...over });
const laterRun = (over = {}) => wfRun({ id: 20, run_number: 2, conclusion: "success", ...over });
const job = (runId, name, conclusion, status = "completed") => ({ name, status, conclusion, url: `https://github.com/o/r/actions/runs/${runId}/job/1` });
const OLD_FAIL = job(10, "verify", "failure");
const OLD_CANCEL = job(10, "verify", "cancelled");
const NEW_OK = job(20, "verify", "success");
const OTHER_OK = job(20, "lint", "success");
const RUNNING = laterRun({ status: "in_progress", conclusion: null });

const ROWS = [
  ["later green run ran the failed check", [OLD_FAIL, NEW_OK], [wfRun(), laterRun()], "success"],
  ["run was not cancelled", [OLD_FAIL, NEW_OK], [wfRun({ conclusion: "failure" }), laterRun()], "failure"],
  ["no later run", [OLD_FAIL], [wfRun()], "failure"],
  ["the other run is older", [OLD_FAIL, NEW_OK], [wfRun({ run_number: 3 }), laterRun()], "failure"],
  ["later run of another workflow", [OLD_FAIL, NEW_OK], [wfRun(), laterRun({ workflow_id: 2 })], "failure"],
  ["later run of another event", [OLD_FAIL, NEW_OK], [wfRun(), laterRun({ event: "workflow_dispatch" })], "failure"],
  ["later run skipped the check", [OLD_FAIL, job(20, "verify", "skipped")], [wfRun(), laterRun()], "failure"],
  ["later run has no check with that name", [OLD_FAIL, OTHER_OK], [wfRun(), laterRun()], "failure"],
  ["later run also skipped a check of that name", [OLD_FAIL, NEW_OK, job(20, "verify", "skipped")], [wfRun(), laterRun()], "failure"],
  ["later run also cancelled a check of that name", [OLD_FAIL, NEW_OK, job(20, "verify", "cancelled")], [wfRun(), laterRun()], "failure"],
  ["a run with id null links no check", [{ ...OLD_FAIL, url: "https://ci.example.com/1" }, NEW_OK], [wfRun({ id: null }), laterRun()], "failure"],
  ["a loop-derived check does not stand in for its run", [job(10, "verify", "success"), job(20, "gate-evidence-reporter", null, "in_progress")], [wfRun({ conclusion: "success" }), laterRun({ status: "in_progress", conclusion: null })], "pending"],
  ["later run concluded failure", [OLD_FAIL, NEW_OK], [wfRun(), laterRun({ conclusion: "failure" })], "failure"],
  ["later run concluded cancelled", [OLD_FAIL, NEW_OK], [wfRun(), laterRun({ conclusion: "cancelled" })], "failure"],
  ["green later run then newest startup_failure without checks", [OLD_FAIL, NEW_OK], [wfRun(), laterRun(), laterRun({ id: 30, run_number: 3, conclusion: "startup_failure" })], "failure"],
  ["green later run then unfinished newest run", [OLD_FAIL, NEW_OK], [wfRun(), laterRun(), laterRun({ id: 30, run_number: 3, status: "in_progress", conclusion: null })], "pending"],
  ["check without an Actions job URL", [{ ...OLD_FAIL, url: "https://ci.example.com/1" }, NEW_OK], [wfRun(), laterRun()], "failure"],
  ["run list unreadable", [OLD_FAIL, NEW_OK], null, "failure"],
  ["cancelled check, later green run skipped that job", [OLD_CANCEL, job(20, "verify", "skipped")], [wfRun(), laterRun()], "none", "verify"],
  ["green old run beside an unfinished run without checks", [job(10, "verify", "success")], [wfRun({ conclusion: "success" }), RUNNING], "pending"],
  ["only failed check belongs to a run that the unfinished run replaces", [OLD_FAIL], [wfRun(), RUNNING], "pending"],
  ["a failed check that still counts wins over pending", [job(30, "x", "failure"), OLD_FAIL], [wfRun(), RUNNING], "failure"],
  ["a later Gate evidence run replaces nothing", [OLD_FAIL], [wfRun({ name: "Gate evidence" }), laterRun({ name: "Gate evidence", status: "queued", conclusion: null })], "failure"],
  ["an unfinished Gate evidence run alone", [job(10, "verify", "success")], [laterRun({ name: "Gate evidence", status: "queued", conclusion: null, workflow_id: 9 })], "success"],
];

const SHAPES = {
  rest: ({ url, ...entry }) => ({ ...entry, details_url: url }),
  rollup: ({ url, status, conclusion, ...entry }) => ({ ...entry, status: status.toUpperCase(), conclusion: (conclusion ?? "").toUpperCase(), detailsUrl: url }),
};

for (const [shape, build] of Object.entries(SHAPES)) {
  test(`selectCountedCheckEntries: replaced-run case table (${shape} entries)`, () => {
    for (const [label, entries, runs, expected, keptName] of ROWS) {
      const counted = selectCountedCheckEntries(entries.map(build), runs).entries;
      assert.equal(deriveLoopCiStatusFromRollup(counted).status, expected, label);
      if (keptName) assert.ok(counted.some((entry) => entry.name === keptName && entry.conclusion.toLowerCase() === "cancelled"), label);
    }
  });
}

test("selectCountedCheckEntries names every unfinished run, also one with its own pending check", () => {
  const runs = [RUNNING, laterRun({ id: 40, workflow_id: 4, status: "queued", conclusion: null })];
  const own = SHAPES.rest(job(40, "build", null, "in_progress"));
  assert.deepEqual(selectCountedCheckEntries([own], runs).unfinishedRunIds, [20, 40]);
  assert.deepEqual(selectCountedCheckEntries([own], null).unfinishedRunIds, []);
});

// A gate-evidence commit status entry (StatusContext-shaped: `.state`).
const gateEvidenceSuccess = { context: "gate-evidence", state: "SUCCESS" };
// A superseded detector run: check-run-shaped, conclusion CANCELLED.
const supersededRunnerCancel = { name: "gate-evidence-runner", status: "COMPLETED", conclusion: "CANCELLED" };
// A superseded queued reporter run is cancelled too (non-cancelling group only
// spares a RUNNING reporter); it leaves the same cosmetic cancelled check-run.
const supersededReporterCancel = { name: "gate-evidence-reporter", status: "COMPLETED", conclusion: "CANCELLED" };
const greenCi = { name: "verify", status: "COMPLETED", conclusion: "SUCCESS" };

test("classifyBenignGateEvidenceUnstable: benign when UNSTABLE is only superseded runner cancellations and gate-evidence is green", () => {
  const rollup = [gateEvidenceSuccess, supersededRunnerCancel, supersededRunnerCancel, greenCi];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, true);
});

test("classifyBenignGateEvidenceUnstable: benign when superseded gate-evidence-reporter cancellations are in the rollup too", () => {
  const rollup = [gateEvidenceSuccess, supersededRunnerCancel, supersededReporterCancel, supersededReporterCancel, greenCi];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, true);
});

test("classifyBenignGateEvidenceUnstable: not benign when mergeStateStatus is not UNSTABLE", () => {
  const rollup = [gateEvidenceSuccess, supersededRunnerCancel];
  assert.equal(classifyBenignGateEvidenceUnstable(rollup, "CLEAN").benign, false);
  assert.equal(classifyBenignGateEvidenceUnstable(rollup, null).benign, false);
});

test("classifyBenignGateEvidenceUnstable: not benign when gate-evidence status is not success", () => {
  const rollup = [{ context: "gate-evidence", state: "FAILURE" }, supersededRunnerCancel];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, false);
  assert.match(result.reason, /gate-evidence status is not success/);
});

test("classifyBenignGateEvidenceUnstable: not benign when a real check is failing beside the cancellations", () => {
  const rollup = [gateEvidenceSuccess, supersededRunnerCancel, { name: "verify", status: "COMPLETED", conclusion: "FAILURE" }];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, false);
  assert.match(result.reason, /verify/);
});

test("classifyBenignGateEvidenceUnstable: not benign when a gate-evidence-runner run FAILED (not cancelled)", () => {
  const rollup = [gateEvidenceSuccess, { name: "gate-evidence-runner", status: "COMPLETED", conclusion: "FAILURE" }];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, false);
  assert.match(result.reason, /gate-evidence-runner/);
});

test("classifyBenignGateEvidenceUnstable: fails closed on an unavailable rollup", () => {
  assert.equal(classifyBenignGateEvidenceUnstable(null, "UNSTABLE").benign, false);
});

test("classifyBenignGateEvidenceUnstable: a success check-run named gate-evidence does NOT stand in for the required status context", () => {
  // The required gate-evidence is a commit STATUS (.context). A CheckRun (.name)
  // named the same, with the StatusContext absent, must not satisfy the guard.
  const gateEvidenceCheckRun = { name: "gate-evidence", status: "COMPLETED", conclusion: "SUCCESS" };
  const rollup = [gateEvidenceCheckRun, supersededRunnerCancel];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, false);
  assert.match(result.reason, /gate-evidence status is not success/);
});

test("classifyBenignGateEvidenceUnstable: a CANCELLED entry named gate-evidence is not a benign job cancellation", () => {
  // Only the two Gate-evidence JOB names are benign-cancellation candidates; a
  // cancelled entry named `gate-evidence` (the status name) is not.
  const rollup = [gateEvidenceSuccess, { name: "gate-evidence", status: "COMPLETED", conclusion: "CANCELLED" }];
  const result = classifyBenignGateEvidenceUnstable(rollup, "UNSTABLE");
  assert.equal(result.benign, false);
  assert.match(result.reason, /gate-evidence=CANCELLED/);
});

test("normalizeStatusCheckRollupStatus returns failure over pending for mixed rollup entries", () => {
  const status = normalizeStatusCheckRollupStatus([
    { status: "IN_PROGRESS", conclusion: null },
    { status: "COMPLETED", conclusion: "FAILURE" },
  ]);

  assert.equal(status, "failure");
});

test("normalizeStatusCheckRollupStatus treats cancelled-only rollup entries as none", () => {
  const status = normalizeStatusCheckRollupStatus([
    { status: "COMPLETED", conclusion: "CANCELLED" },
  ]);

  assert.equal(status, "none");
});

test("normalizeHeadScopedCiContract emits shared wait semantics for missing rollup", () => {
  const contract = normalizeHeadScopedCiContract({ checkRunsStatus: normalizeStatusCheckRollupStatus([]) });

  assert.equal(contract.overallStatus, "none");
  assert.equal(contract.rollup.none, true);
  assert.equal(contract.semantics.wait, true);
  assert.equal(contract.semantics.blocked, false);
  assert.equal(contract.semantics.timeoutDisposition, "remain_waiting");
});

test("normalizeStatusCheckRollupStatus keeps cancelled completed entries from being masked by success", () => {
  const status = normalizeStatusCheckRollupStatus([
    { status: "COMPLETED", conclusion: "SUCCESS" },
    { status: "COMPLETED", conclusion: "CANCELLED" },
  ]);

  assert.equal(status, "none");
});

test("summarizeHeadScopedCheckRunsSignal preserves unsupported completed conclusions", () => {
  const summary = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { status: "COMPLETED", conclusion: "CANCELLED" },
    ],
  });

  assert.equal(summary.status, "none");
  assert.equal(summary.unsupportedCompleted, true);
});

test("summarizeHeadScopedCheckRunsSignal flags all-queued as a zero-allocation stall (#1631)", () => {
  // Every check-run still `queued` (no runner allocated / no job picked up) →
  // allQueued true. This is the zero-allocation stall signal the CI watcher
  // bails on instead of burning its full watch budget.
  const stalled = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "queued", conclusion: null, name: "build" },
      { status: "QUEUED", conclusion: null, name: "lint" },
    ],
  });
  assert.equal(stalled.allQueued, true);
  assert.equal(stalled.status, "pending");
});

test("summarizeHeadScopedCheckRunsSignal clears allQueued when any job is progressing (#1631)", () => {
  // A run that IS progressing (in_progress / completed) must NOT read as a
  // zero-allocation stall.
  const inProgress = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "queued", conclusion: null, name: "build" },
      { status: "in_progress", conclusion: null, name: "lint" },
    ],
  });
  assert.equal(inProgress.allQueued, false);

  const completed = summarizeHeadScopedCheckRunsSignal({
    check_runs: [{ status: "completed", conclusion: "success", name: "build" }],
  });
  assert.equal(completed.allQueued, false);
});

test("summarizeHeadScopedCheckRunsSignal reports allQueued false for an empty set", () => {
  const empty = summarizeHeadScopedCheckRunsSignal({ check_runs: [] });
  assert.equal(empty.allQueued, false);
});

test("summarizeHeadScopedCheckRunsSignal returns failure over pending for mixed check runs", () => {
  const { status } = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "IN_PROGRESS", conclusion: null },
      { status: "COMPLETED", conclusion: "FAILURE" },
    ],
  });

  assert.equal(status, "failure");
});

test("summarizeHeadScopedCheckRunsSignal treats cancelled completed check runs as none", () => {
  const { status } = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "CANCELLED" },
    ],
  });

  assert.equal(status, "none");
});

test("normalizeStatusCheckRollupStatus treats successful status-context rollup entries as success", () => {
  const status = normalizeStatusCheckRollupStatus([
    { state: "SUCCESS" },
  ]);

  assert.equal(status, "success");
});

test("summarizeHeadScopedCheckRunsSignal treats skipped completed check runs as success", () => {
  const { status } = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "SKIPPED" },
    ],
  });

  assert.equal(status, "success");
});

test("summarizeHeadScopedCheckRunsSignal keeps cancelled completed runs from being masked by success", () => {
  const { status } = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "SUCCESS" },
      { status: "COMPLETED", conclusion: "CANCELLED" },
    ],
  });

  assert.equal(status, "none");
});

test("normalizeHeadScopedCommitStatus returns failure when statuses include error", () => {
  const status = normalizeHeadScopedCommitStatus({
    statuses: [
      { state: "pending" },
      { state: "error" },
    ],
  });

  assert.equal(status, "failure");
});

test("mergeHeadScopedCiStatuses keeps failure-over-pending-over-success precedence", () => {
  assert.equal(mergeHeadScopedCiStatuses("pending", "success"), "pending");
  assert.equal(mergeHeadScopedCiStatuses("success", "failure"), "failure");
  assert.equal(mergeHeadScopedCiStatuses("none", "success"), "success");
});

test("normalizeHeadScopedCiContract emits wait semantics for pending and none", () => {
  const pending = normalizeHeadScopedCiContract({ checkRunsStatus: "pending", commitStatus: "none" });
  assert.equal(pending.overallStatus, "pending");
  assert.equal(pending.rollup.pending, true);
  assert.equal(pending.semantics.wait, true);
  assert.equal(pending.semantics.blocked, false);
  assert.equal(pending.semantics.timeoutDisposition, "remain_waiting");

  const none = normalizeHeadScopedCiContract({ checkRunsStatus: "none", commitStatus: "none" });
  assert.equal(none.overallStatus, "none");
  assert.equal(none.rollup.none, true);
  assert.equal(none.semantics.wait, true);
  assert.equal(none.semantics.blocked, false);
  assert.equal(none.semantics.timeoutDisposition, "remain_waiting");
});

test("normalizeHeadScopedCiContract keeps unsupported completed check-runs from being masked by commit-status success", () => {
  const contract = normalizeHeadScopedCiContract({
    checkRunsStatus: "none",
    commitStatus: "success",
    checkRunsUnsupportedCompleted: true,
  });

  assert.equal(contract.overallStatus, "none");
  assert.equal(contract.semantics.wait, true);
});

test("normalizeHeadScopedCiContract emits blocked semantics for failure", () => {
  const blocked = normalizeHeadScopedCiContract({ checkRunsStatus: "failure", commitStatus: "pending" });

  assert.equal(blocked.overallStatus, "failure");
  assert.equal(blocked.rollup.failure, true);
  assert.equal(blocked.semantics.wait, false);
  assert.equal(blocked.semantics.blocked, true);
  assert.equal(blocked.semantics.timeoutDisposition, "not_applicable");
});

test("summarizeHeadScopedCheckRunsSignal returns failureDetails for failed runs", () => {
  const summary = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "SUCCESS", name: "ci" },
      { status: "COMPLETED", conclusion: "FAILURE", name: "copilot" },
      { status: "COMPLETED", conclusion: "FAILURE", name: "lint" },
    ],
  });

  assert.equal(summary.status, "failure");
  assert.deepEqual(summary.failureDetails, ["copilot", "lint"]);
});

test("summarizeHeadScopedCheckRunsSignal omits empty names from failureDetails", () => {
  const summary = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "FAILURE" },
      { status: "COMPLETED", conclusion: "FAILURE", name: "" },
      { status: "COMPLETED", conclusion: "FAILURE", name: "lint" },
    ],
  });

  assert.equal(summary.status, "failure");
  assert.deepEqual(summary.failureDetails, ["lint"]);
});

test("summarizeHeadScopedCheckRunsSignal returns failureDetails undefined when no failures", () => {
  const summary = summarizeHeadScopedCheckRunsSignal({
    check_runs: [
      { status: "COMPLETED", conclusion: "SUCCESS", name: "ci" },
    ],
  });

  assert.equal(summary.status, "success");
  assert.equal(summary.failureDetails, undefined);
});

// ---------------------------------------------------------------------------
// deriveLoopCiStatusFromRollup / gate-evidence exclusion (#1358)
// ---------------------------------------------------------------------------

test("LOOP_DERIVED_CI_CHECK_NAME is the gate-evidence check", () => {
  assert.equal(LOOP_DERIVED_CI_CHECK_NAME, "gate-evidence");
});

test("LOOP_DERIVED_CI_CHECK_NAMES covers the status context and every workflow job's check run", () => {
  assert.deepEqual([...LOOP_DERIVED_CI_CHECK_NAMES], ["gate-evidence", "gate-evidence-runner", "gate-evidence-reporter", "head-declared-keys"]);
});

test("resolveNamedContextState resolves one named context's own state, independent of the rest of the rollup", () => {
  const rollup = [
    { status: "COMPLETED", conclusion: "SUCCESS", name: "verify" },
    { state: "PENDING", context: "gate-evidence" },
  ];
  assert.equal(resolveNamedContextState(rollup, "gate-evidence"), "pending");
  assert.equal(resolveNamedContextState(rollup, "verify"), "success");
  assert.equal(resolveNamedContextState(rollup, "missing-context"), "none");
  assert.equal(resolveNamedContextState([{ state: "SUCCESS", context: "gate-evidence" }], "gate-evidence"), "success");
  assert.equal(resolveNamedContextState(null, "gate-evidence"), "none");
});

test("partitionEntriesByCheckName accepts several names and still accepts one", () => {
  const entries = [
    { name: "verify" },
    { name: "gate-evidence-runner" },
    { context: "gate-evidence" },
  ];

  const many = partitionEntriesByCheckName(entries, LOOP_DERIVED_CI_CHECK_NAMES);
  assert.equal(many.matched.length, 2);
  assert.deepEqual(many.rest.map((entry) => entry.name), ["verify"]);

  const one = partitionEntriesByCheckName(entries, LOOP_DERIVED_CI_CHECK_NAME);
  assert.equal(one.matched.length, 1);
  assert.equal(one.rest.length, 2);
});

// The live PR-1492 shape that deadlocked: every real check green, plus a
// gate-evidence-runner run cancelled by the workflow's own concurrency and the
// gate-evidence status pending on the very verdict the loop could not post
// while CI read "none". Excluding both loop-derived entries (a cancelled run
// is deliberately not green — that policy is unchanged) resolves it to success.
test("a cancelled gate-evidence-runner beside green checks no longer blocks the loop", () => {
  const { status, excludedFailureDetails } = deriveLoopCiStatusFromRollup([
    { __typename: "CheckRun", name: "gate-evidence-runner", status: "COMPLETED", conclusion: "CANCELLED" },
    { __typename: "CheckRun", name: "changes", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "gate-evidence-runner", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "verify-suite (test:core)", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "viewer-smoke", status: "COMPLETED", conclusion: "SKIPPED" },
    { __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "StatusContext", context: "gate-evidence", state: "PENDING" },
  ]);

  assert.equal(status, "success");
  assert.deepEqual(excludedFailureDetails, []);
});

test("a cancelled run on a REAL check still blocks — the fail-closed policy is untouched", () => {
  const { status } = deriveLoopCiStatusFromRollup([
    { __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "CANCELLED" },
    { __typename: "CheckRun", name: "changes", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "gate-evidence-runner", status: "COMPLETED", conclusion: "CANCELLED" },
  ]);

  assert.equal(status, "none");
});

test("a failing gate-evidence-runner is still surfaced as an excluded failure, never masked", () => {
  const { status, excludedFailureDetails } = deriveLoopCiStatusFromRollup([
    { __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "gate-evidence-runner", status: "COMPLETED", conclusion: "FAILURE" },
  ]);

  assert.equal(status, "success");
  assert.deepEqual(excludedFailureDetails, ["gate-evidence"]);
});

test("partitionEntriesByCheckName splits rollup entries by name/context", () => {
  const { matched, rest } = partitionEntriesByCheckName(
    [
      { name: "gate-evidence", status: "COMPLETED", conclusion: "FAILURE" },
      { name: "test-scripts", status: "COMPLETED", conclusion: "SUCCESS" },
      { context: "gate-evidence" },
    ],
    "gate-evidence",
  );

  assert.equal(matched.length, 2);
  assert.equal(rest.length, 1);
  assert.equal(rest[0].name, "test-scripts");
});

// #1387: gate-evidence red-alone must derive plain "success", not an
// "unconfirmed" crediblyGreen — every reason it can be red is independently
// tracked elsewhere in the loop snapshot, so excluding it loses no signal.
test("deriveLoopCiStatusFromRollup: gate-evidence as the ONLY failing check yields success and excludes it", () => {
  const result = deriveLoopCiStatusFromRollup([
    { name: "gate-evidence", status: "COMPLETED", conclusion: "FAILURE" },
    { name: "test-scripts", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "test-core", status: "COMPLETED", conclusion: "SUCCESS" },
  ]);

  assert.equal(result.status, "success");
  assert.deepEqual(result.excludedFailureDetails, ["gate-evidence"]);
});

test("deriveLoopCiStatusFromRollup: a real failing check alongside gate-evidence still fails (not masked)", () => {
  const result = deriveLoopCiStatusFromRollup([
    { name: "gate-evidence", status: "COMPLETED", conclusion: "FAILURE" },
    { name: "test-scripts", status: "COMPLETED", conclusion: "FAILURE" },
  ]);

  assert.equal(result.status, "failure");
  assert.deepEqual(result.excludedFailureDetails, ["gate-evidence"]);
});

test("deriveLoopCiStatusFromRollup: all-green rollup with no gate-evidence entry is unchanged", () => {
  const result = deriveLoopCiStatusFromRollup([
    { name: "test-scripts", status: "COMPLETED", conclusion: "SUCCESS" },
  ]);

  assert.equal(result.status, "success");
  assert.deepEqual(result.excludedFailureDetails, []);
});

test("deriveLoopCiStatusFromRollup: a passing gate-evidence entry does not get reported as excluded", () => {
  const result = deriveLoopCiStatusFromRollup([
    { name: "gate-evidence", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "test-scripts", status: "COMPLETED", conclusion: "SUCCESS" },
  ]);

  assert.equal(result.status, "success");
  assert.deepEqual(result.excludedFailureDetails, []);
});
