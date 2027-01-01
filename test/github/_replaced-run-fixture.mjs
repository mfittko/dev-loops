// The job list of cancelled run 33932591754 of this repository, plus a later green run that ran both.
export const CANCELLED_RUN_ID = 33932591754;
export const GREEN_RUN_ID = 33932600000;

const url = (runId, job) => `https://github.com/mfittko/dev-loops/actions/runs/${runId}/job/${job}`;
const check = (runId, job, name, conclusion) => ({ name, status: "completed", conclusion, details_url: url(runId, job) });

export const workflowRun = (over) => ({
  id: CANCELLED_RUN_ID, workflow_id: 1, name: "CI", event: "pull_request", run_number: 1,
  status: "completed", conclusion: "cancelled", ...over,
});
export const REPLACED_RUNS = [workflowRun(), workflowRun({ id: GREEN_RUN_ID, run_number: 2, conclusion: "success" })];

const OLD_JOBS = [
  ["changes", "success"], ["verify-suite (test:core)", "success"], ["verify-suite (test:docs)", "success"],
  ["verify-suite (test:scripts, shard 2/2)", "success"], ["verify-suite (test:workflows)", "success"],
  ["verify-suite (test:scripts, shard 1/2)", "cancelled"], ["verify-suite (test:assets)", "success"],
  ["verify-suite (test:extension)", "success"], ["verify-suite (test:pack)", "success"],
  ["verify-suite (test:dev-loop)", "success"], ["viewer-smoke", "success"], ["article-smoke", "skipped"],
  ["deck-smoke", "skipped"], ["verify", "failure"],
];
export const REPLACED_CHECK_RUNS = [
  ...OLD_JOBS.map(([name, conclusion], i) => check(CANCELLED_RUN_ID, i + 1, name, conclusion)),
  check(GREEN_RUN_ID, 101, "verify", "success"),
  check(GREEN_RUN_ID, 102, "verify-suite (test:scripts, shard 1/2)", "success"),
];

// The two runChild reads behind merge-pr's ci_green: the head's run list and the second rollup read. null for any other call.
export function ciReadStub(args, view, runs = []) {
  const ok = (payload) => ({ code: 0, stdout: JSON.stringify(payload), stderr: "" });
  if (String(args.at(-1)).includes("/actions/runs?head_sha=")) return ok([{ workflow_runs: runs }]);
  if (args[0] === "pr" && args[1] === "view" && args.at(-1) === "headRefOid,statusCheckRollup") {
    return ok({ headRefOid: view.headRefOid, statusCheckRollup: view.statusCheckRollup });
  }
  return null;
}

export const toRollup = (checks) => checks.map(({ details_url: detailsUrl, status, conclusion, name }) =>
  ({ name, status: status.toUpperCase(), conclusion: (conclusion ?? "").toUpperCase(), detailsUrl }));

const GREEN_ROLLUP = [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }];
// The recorded check list, with a UI e2e check that failed in the cancelled run and passed in the later one.
const REPLACED_ROLLUP = toRollup([
  ...REPLACED_CHECK_RUNS.filter((run) => run.name !== "viewer-smoke"),
  check(CANCELLED_RUN_ID, 90, "viewer-smoke", "failure"),
  check(GREEN_RUN_ID, 103, "viewer-smoke", "success"),
]);

// The CI cases of the loop state readers. `runs: null` is an unreadable run list beside an unfinished suite.
export const CI_SCENARIOS = {
  replaced: { rollup: REPLACED_ROLLUP, runs: REPLACED_RUNS },
  unfinished: { rollup: GREEN_ROLLUP, runs: [workflowRun({ id: GREEN_RUN_ID, status: "queued", conclusion: null })] },
  failed: { rollup: REPLACED_ROLLUP, runs: [workflowRun({ conclusion: "failure" })] },
  unreadable: { rollup: GREEN_ROLLUP, runs: null },
  moved: { rollup: GREEN_ROLLUP, runs: [], moved: true },
};

// Answers the run list, the check suites and the second rollup read of one scenario. null for any other call.
export function scenarioStub(args, headSha, { rollup, runs, moved }) {
  const last = String(args.at(-1));
  if (last.includes("/actions/runs?head_sha=") && runs === null) return { code: 1, stdout: "", stderr: "HTTP 403" };
  if (last.includes("/check-suites?")) {
    return { code: 0, stdout: JSON.stringify([{ check_suites: [{ app: { slug: "github-actions" }, status: "in_progress" }] }]), stderr: "" };
  }
  return ciReadStub(args, { headRefOid: moved ? "f".repeat(40) : headSha, statusCheckRollup: rollup }, runs ?? []);
}
