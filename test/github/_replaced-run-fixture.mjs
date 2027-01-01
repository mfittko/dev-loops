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
