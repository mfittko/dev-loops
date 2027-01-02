const VALID_HEAD_SCOPED_CI_STATUSES = new Set(["success", "failure", "pending", "none"]);
const FAILURE_CONCLUSIONS = new Set(["FAILURE", "ACTION_REQUIRED", "TIMED_OUT", "STARTUP_FAILURE"]);
const SUCCESS_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const STATUS_CONTEXT_FAILURE_STATES = new Set(["FAILURE", "ERROR"]);
const STATUS_CONTEXT_PENDING_STATES = new Set(["PENDING", "EXPECTED"]);
const STATUS_CONTEXT_SUCCESS_STATES = new Set(["SUCCESS"]);

/**
 * Name of the explicit commit STATUS dev-loops posts on its own pull requests
 * from `.github/workflows/gate-evidence.yml`. Its conclusion is DERIVED from
 * the loop's own progress (a clean current-head pre_approval_gate verdict),
 * not an independent build/test signal — so the loop must exclude it when
 * deriving the CI status that gates its own pre_approval step. Otherwise the
 * loop could never post the very verdict that would turn this check green
 * (#1358). This constant names ONLY the status context; the workflow also
 * surfaces as a check run, so anything partitioning check runs must use
 * `LOOP_DERIVED_CI_CHECK_NAMES` below. It remains the label reported in
 * `excludedFailureDetails` for either shape, since both name one workflow.
 */
export const LOOP_DERIVED_CI_CHECK_NAME = "gate-evidence";

/**
 * The same workflow ALSO surfaces as check runs under its three job ids
 * (`gate-evidence-runner`, the compute-heavy detector,
 * `gate-evidence-reporter`, the always-settling job that owns the status
 * above — see docs/decisions/0076 — and `head-declared-keys`, the
 * credential-less key reporter, docs/decisions/0234) beside the commit status
 * named above, and all are the loop's own derived signal. Excluding only the status context
 * left either job's conclusion gating the loop's own pre_approval step: once
 * the workflow gained job-level concurrency, a superseded run is cancelled as
 * normal operation, and a cancelled run is deliberately NOT treated as green
 * (see normalizeStatusCheckRollupStatus) — so one routine cancellation made
 * the whole head read "none" and the loop waited on CI forever.
 */
export const LOOP_DERIVED_CI_CHECK_NAMES = Object.freeze([
  LOOP_DERIVED_CI_CHECK_NAME,
  "gate-evidence-runner",
  "gate-evidence-reporter",
  // The credential-less job that reports PR-head-declared config keys (docs/decisions/0234).
  "head-declared-keys",
]);

/**
 * The two Gate-evidence JOB check-run names — the detector and the reporter.
 * These (and ONLY these, never the `gate-evidence` status name) are the runs
 * whose superseded CANCELLED check-runs `classifyBenignGateEvidenceUnstable`
 * treats as cosmetic UNSTABLE noise.
 */
export const GATE_EVIDENCE_JOB_CHECK_NAMES = Object.freeze([
  "gate-evidence-runner",
  "gate-evidence-reporter",
]);

/** `name:` of that workflow. A list of workflow runs names the workflow, not its jobs. */
export const LOOP_DERIVED_CI_WORKFLOW_NAME = "Gate evidence";

/** The workflow runs (`gh run list` fields) without the loop's own Gate evidence runs. */
export const withoutLoopDerivedRuns = <Run extends { name?: unknown; workflowName?: unknown }>(runs: readonly Run[]) =>
  runs.filter((run) => (run?.workflowName ?? run?.name) !== LOOP_DERIVED_CI_WORKFLOW_NAME);

type CiStatus ="success" | "failure" | "pending" | "none";

function checkEntryName(entry: any): string {
  if (typeof entry?.name === "string" && entry.name.length > 0) return entry.name;
  if (typeof entry?.context === "string" && entry.context.length > 0) return entry.context;
  return "";
}

// The run id in an Actions job URL, else null (a check Actions does not own).
export function actionsJobRunId(url: unknown): number | null {
  const match = /\/actions\/runs\/([1-9]\d*)\/job\/\d+$/.exec(typeof url === "string" ? url : "");
  return match ? Number(match[1]) : null;
}

const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : "");

/** The fields of a workflow run that the replaced-run rule reads. A run without the numbers replaces nothing. */
export interface HeadWorkflowRun {
  id?: number;
  workflow_id?: number;
  event?: string | null;
  run_number?: number;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
}

/**
 * Apply the replaced-run rule to the checks of one head ("Replaced workflow runs"
 * in skills/docs/copilot-ci-status-contract.md). Accepts check runs
 * (`details_url`) and `statusCheckRollup` entries (`detailsUrl`).
 *
 * @param {Array<object>} entries
 * @param {Array<object>|null} runs The head's workflow runs; null (unreadable) counts every check.
 * @param {(entry: object) => boolean} [canShowPending] False for a check that the caller's later filters drop.
 * @returns {{ entries: Array<object>, unfinishedRunIds: Array<number> }} The counted
 *   entries plus the nameless pending entries, and the ids of all unfinished runs
 *   except Gate evidence runs.
 */
export function selectCountedCheckEntries(entries: any, runs: readonly HeadWorkflowRun[] | null, canShowPending: (entry: any) => boolean = () => true): { entries: any[]; unfinishedRunIds: number[] } {
  const list: any[] = Array.isArray(entries) ? entries : [];
  if (!Array.isArray(runs)) return { entries: list, unfinishedRunIds: [] };
  const runIdOf = (entry: any) => actionsJobRunId(entry?.details_url ?? entry?.detailsUrl);
  // The newest later run of the same workflow and event, which alone decides; only a cancelled run has one.
  // The loop never waits for its own signal: a Gate evidence run adds no pending entry, so it replaces no run either.
  const newestLaterRun = (run: HeadWorkflowRun | undefined) => (run?.status === "completed" && run.conclusion === "cancelled" && Number.isInteger(run.workflow_id)
    && Number.isInteger(run.run_number) && typeof run.event === "string"
    ? runs.filter((later) => later?.workflow_id === run.workflow_id && later.event === run.event && later.run_number! > run.run_number!
      && later.name !== LOOP_DERIVED_CI_WORKFLOW_NAME).sort((a, b) => b.run_number! - a.run_number!)[0]
    : undefined);
  const byId = new Map(runs.map((run) => [run?.id, run]));
  const counted = list.filter((entry) => {
    const runId = runIdOf(entry);
    const newest = runId === null ? undefined : newestLaterRun(byId.get(runId));
    if (!newest) return true;
    if (newest.status !== "completed") return false;
    if (newest.conclusion !== "success") return true;
    if (SUCCESS_CONCLUSIONS.has(lower(entry.conclusion).toUpperCase())) return false;
    const name = checkEntryName(entry);
    const twins = list.filter((other) => runIdOf(other) === newest.id && checkEntryName(other) === name);
    return !name || twins.length === 0 || twins.some((other) => ["skipped", "cancelled"].includes(lower(other.conclusion)));
  });
  const showsPending = new Set(counted.filter((entry) => lower(entry?.status) && lower(entry.status) !== "completed"
    && !LOOP_DERIVED_CI_CHECK_NAMES.includes(checkEntryName(entry)) && canShowPending(entry)).map(runIdOf));
  const unfinished = runs.filter((run) => run && run.status !== "completed" && run.name !== LOOP_DERIVED_CI_WORKFLOW_NAME);
  return {
    entries: [...counted, ...unfinished.filter((run) => !showsPending.has(run.id!)).map((run) => ({ status: run.status ?? "in_progress" }))],
    unfinishedRunIds: unfinished.map((run) => run.id!),
  };
}

/**
 * Split rollup/check-run entries into those matching `targetName` and the rest.
 * Shared by both statusCheckRollup-shaped and check-runs-shaped payloads —
 * both use `.name` (check-runs also use `.context` for legacy StatusContext).
 *
 * @param {Array<object>} entries
 * @param {string|Array<string>} targetName One name, or several to match.
 * @returns {{ matched: Array<object>, rest: Array<object> }}
 */
export function partitionEntriesByCheckName(entries: unknown, targetName: string | readonly string[]): { matched: any[]; rest: any[] } {
  const list = Array.isArray(entries) ? entries : [];
  const targets = new Set(Array.isArray(targetName) ? targetName : [targetName]);
  const matched: any[] = [];
  const rest: any[] = [];
  for (const entry of list) {
    (targets.has(checkEntryName(entry)) ? matched : rest).push(entry);
  }
  return { matched, rest };
}

function normalizeHeadScopedCiStatus(status: unknown): CiStatus {
  // `has` is the check for the casts.
  return VALID_HEAD_SCOPED_CI_STATUSES.has(status as string) ? status as CiStatus : "none";
}

function buildCiContract(overallStatus: CiStatus) {
  const isWaiting = overallStatus === "pending" || overallStatus === "none";

  return {
    overallStatus,
    rollup: {
      success: overallStatus === "success",
      pending: overallStatus === "pending",
      failure: overallStatus === "failure",
      none: overallStatus === "none",
    },
    semantics: {
      wait: isWaiting,
      blocked: overallStatus === "failure",
      timeoutDisposition: isWaiting ? "remain_waiting" : "not_applicable",
    },
  };
}

/**
 * Normalize the PR `statusCheckRollup` payload into a stable status.
 * Supports both CheckRun-style entries (`status` + `conclusion`) and legacy
 * StatusContext-style entries (`state`).
 *
 * @param {Array<object>} rollup
 * @returns {"success"|"failure"|"pending"|"none"}
 */
export function normalizeStatusCheckRollupStatus(rollup: unknown): CiStatus {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return "none";
  }

  let hasPending = false;
  let hasFailure = false;
  let hasSuccess = false;
  let hasUnsupportedCompleted = false;

  for (const check of rollup) {
    const state = typeof check?.state === "string" ? check.state.toUpperCase() : "";
    if (STATUS_CONTEXT_FAILURE_STATES.has(state)) {
      hasFailure = true;
      continue;
    }
    if (STATUS_CONTEXT_PENDING_STATES.has(state)) {
      hasPending = true;
      continue;
    }
    if (STATUS_CONTEXT_SUCCESS_STATES.has(state)) {
      hasSuccess = true;
      continue;
    }

    const status = typeof check?.status === "string" ? check.status.toUpperCase() : "";
    const conclusion = typeof check?.conclusion === "string" ? check.conclusion.toUpperCase() : "";

    if (status === "COMPLETED" && FAILURE_CONCLUSIONS.has(conclusion)) {
      hasFailure = true;
      continue;
    }

    if (status !== "COMPLETED") {
      hasPending = true;
      continue;
    }

    if (SUCCESS_CONCLUSIONS.has(conclusion)) {
      hasSuccess = true;
      continue;
    }

    hasUnsupportedCompleted = true;
  }

  if (hasFailure) return "failure";
  if (hasPending) return "pending";
  if (hasUnsupportedCompleted) return "none";
  if (hasSuccess) return "success";
  return "none";
}

/**
 * Resolve the normalized status of ONE named context/check within a
 * `statusCheckRollup` (or check-runs-shaped) payload — e.g. whether the
 * required `gate-evidence` context itself (as opposed to the loop's own
 * exclusion of it, see `deriveLoopCiStatusFromRollup`) is success, failure,
 * pending, or absent. Reuses the same name matching
 * (`partitionEntriesByCheckName`) and state normalization
 * (`normalizeStatusCheckRollupStatus`) the rollup helpers on this module
 * already use, so a caller that needs one context's own state (e.g.
 * merge-pr.mjs naming the real cause of a block on `gate-evidence`) does not
 * re-derive name matching or status normalization.
 *
 * @param {Array<object>} rollup
 * @param {string} contextName
 * @returns {"success"|"failure"|"pending"|"none"}
 */
export function resolveNamedContextState(rollup: unknown, contextName: string): CiStatus {
  const { matched } = partitionEntriesByCheckName(rollup, contextName);
  return normalizeStatusCheckRollupStatus(matched);
}

/**
 * Summarize the GitHub check-runs API payload for one head SHA.
 *
 * `allQueued` is the zero-allocation stall signal (#1631): true when at least one
 * check-run is present AND every one is still in the `queued` status — i.e. no
 * runner has been allocated to any job (no job picked up / in_progress / completed).
 * The CI watcher uses it to bail early on a stuck GitHub Actions queue instead
 * of burning the full watch budget.
 *
 * @param {object} payload
 * @returns {{ status: "success"|"failure"|"pending"|"none", unsupportedCompleted: boolean, allQueued: boolean, failureDetails?: Array<string> }}
 */
export function summarizeHeadScopedCheckRunsSignal(payload: any): { status: CiStatus; unsupportedCompleted: boolean; allQueued: boolean; failureDetails?: string[] } {
  const runs = Array.isArray(payload?.check_runs) ? payload.check_runs : [];
  if (runs.length === 0) {
    return { status: "none", unsupportedCompleted: false, allQueued: false };
  }

  let hasPending = false;
  let hasFailure = false;
  let hasSuccess = false;
  let hasUnsupportedCompleted = false;
  let allQueued = true; // every run is status "queued" (zero runner allocation)
  const failureDetails: string[] = [];

  for (const run of runs) {
    const status = typeof run?.status === "string" ? run.status.toUpperCase() : "";
    const conclusion = typeof run?.conclusion === "string" ? run.conclusion.toUpperCase() : "";

    if (status !== "QUEUED") {
      allQueued = false;
    }

    if (status !== "COMPLETED") {
      hasPending = true;
      continue;
    }

    if (FAILURE_CONCLUSIONS.has(conclusion)) {
      hasFailure = true;
      const name = typeof run?.name === "string" ? run.name : "";
      if (name) failureDetails.push(name);
      continue;
    }

    if (SUCCESS_CONCLUSIONS.has(conclusion)) {
      hasSuccess = true;
      continue;
    }

    hasUnsupportedCompleted = true;
  }

  if (hasFailure) return { status: "failure", unsupportedCompleted: hasUnsupportedCompleted, allQueued, failureDetails };
  if (hasPending) return { status: "pending", unsupportedCompleted: hasUnsupportedCompleted, allQueued };
  if (hasUnsupportedCompleted) return { status: "none", unsupportedCompleted: true, allQueued };
  if (hasSuccess) return { status: "success", unsupportedCompleted: false, allQueued };
  return { status: "none", unsupportedCompleted: false, allQueued };
}

/**
 * Normalize the GitHub commit-status API payload for one head SHA into a stable status.
 *
 * @param {object} payload
 * @returns {"success"|"failure"|"pending"|"none"}
 */
export function normalizeHeadScopedCommitStatus(payload: any): CiStatus {
  const statuses = Array.isArray(payload?.statuses) ? payload.statuses : [];
  if (statuses.length === 0) {
    return "none";
  }

  let hasPending = false;
  let hasFailure = false;
  let hasSuccess = false;

  for (const statusItem of statuses) {
    const state = typeof statusItem?.state === "string" ? statusItem.state.toLowerCase() : "";
    if (state === "pending") {
      hasPending = true;
      continue;
    }
    if (state === "failure" || state === "error") {
      hasFailure = true;
      continue;
    }
    if (state === "success") {
      hasSuccess = true;
      continue;
    }
  }

  if (hasFailure) return "failure";
  if (hasPending) return "pending";
  if (hasSuccess) return "success";
  return "none";
}

/**
 * Merge head-scoped check-runs + commit-status signals into one deterministic status.
 *
 * @param {"success"|"failure"|"pending"|"none"} checkRunsStatus
 * @param {"success"|"failure"|"pending"|"none"} commitStatus
 * @returns {"success"|"failure"|"pending"|"none"}
 */
export function mergeHeadScopedCiStatuses(checkRunsStatus: unknown, commitStatus: unknown): CiStatus {
  const normalizedCheckRunsStatus = normalizeHeadScopedCiStatus(checkRunsStatus);
  const normalizedCommitStatus = normalizeHeadScopedCiStatus(commitStatus);

  if (normalizedCheckRunsStatus === "failure" || normalizedCommitStatus === "failure") {
    return "failure";
  }
  if (normalizedCheckRunsStatus === "pending" || normalizedCommitStatus === "pending") {
    return "pending";
  }
  if (normalizedCheckRunsStatus === "success" || normalizedCommitStatus === "success") {
    return "success";
  }
  return "none";
}

/**
 * Normalize current-head CI inputs into one machine-readable contract output.
 *
 * @param {{
 *  checkRunsStatus?: "success"|"failure"|"pending"|"none"|null,
 *  commitStatus?: "success"|"failure"|"pending"|"none"|null,
 *  checkRunsUnsupportedCompleted?: boolean|null
 * }} input
 * @returns {{
 *  overallStatus: "success"|"failure"|"pending"|"none",
 *  rollup: { success: boolean, pending: boolean, failure: boolean, none: boolean },
 *  semantics: { wait: boolean, blocked: boolean, timeoutDisposition: "remain_waiting"|"not_applicable" }
 * }}
 */
export function normalizeHeadScopedCiContract({
  checkRunsStatus = "none",
  commitStatus = "none",
  checkRunsUnsupportedCompleted = false,
}: {
  checkRunsStatus?: CiStatus | null;
  commitStatus?: CiStatus | null;
  checkRunsUnsupportedCompleted?: boolean | null;
} = {}) {
  const overallStatus = mergeHeadScopedCiStatuses(
    normalizeHeadScopedCiStatus(checkRunsStatus ?? "none"),
    normalizeHeadScopedCiStatus(commitStatus ?? "none"),
  );

  if (checkRunsUnsupportedCompleted === true && overallStatus === "success") {
    return buildCiContract("none");
  }

  return buildCiContract(overallStatus);
}

/**
 * Classify a `mergeStateStatus === "UNSTABLE"` as BENIGN when the required
 * `gate-evidence` commit status is itself `success` and the ONLY non-success
 * rollup entries are superseded Gate-evidence job check-runs (the
 * `gate-evidence-runner` detector OR the `gate-evidence-reporter`, conclusion
 * `CANCELLED`).
 *
 * Both jobs cancel superseded runs: the detector via `cancel-in-progress`, the
 * reporter via its non-cancelling group cancelling a still-queued run superseded
 * by a newer one. Each leaves a `cancelled` check-run on the head, so
 * `mergeStateStatus` reads `UNSTABLE` on nearly every PR even when the required
 * `gate-evidence` status on the head is green. The cancellation is correct and
 * stays (docs/decisions/0076); this classifier only lets a reader distinguish
 * that cosmetic noise from a real non-success.
 *
 * Fail-closed: only an actual `UNSTABLE` with a `success` `gate-evidence` status
 * and no other non-success entry is benign. A failed (not cancelled) Gate-evidence
 * job, a non-success `gate-evidence` status, or any other failing/pending check
 * makes it non-benign.
 *
 * ponytail: `gh pr view --json statusCheckRollup` returns a single bounded page
 * (~100 contexts); a very chatty PR could exceed it and hide a real failure,
 * failing this open. Acceptable because this is a display-only surface — the
 * merge path never consults it. Do NOT wire this classifier into a merge
 * decision without adding pagination.
 *
 * @param {Array<object>} rollup A `gh pr view --json statusCheckRollup` payload.
 * @param {string|null} mergeStateStatus
 * @returns {{ benign: boolean, reason: string }}
 */
export function classifyBenignGateEvidenceUnstable(rollup: unknown, mergeStateStatus: unknown): { benign: boolean; reason: string } {
  const state = typeof mergeStateStatus === "string" ? mergeStateStatus.toUpperCase() : "";
  if (state !== "UNSTABLE") {
    return { benign: false, reason: "mergeStateStatus is not UNSTABLE" };
  }
  if (!Array.isArray(rollup)) {
    return { benign: false, reason: "status rollup unavailable" };
  }
  // The required gate-evidence signal is a commit STATUS (a StatusContext,
  // `.context`), never a check-run (`.name`). Anchor the success guard on the
  // StatusContext alone so a same-named success check-run can never stand in for
  // an absent required status (partitionEntriesByCheckName matches `.name` OR
  // `.context`, so it would otherwise accept either).
  const gateEvidenceStatusEntries = rollup.filter(
    (entry) => entry?.context === LOOP_DERIVED_CI_CHECK_NAME && typeof entry?.state === "string",
  );
  if (normalizeStatusCheckRollupStatus(gateEvidenceStatusEntries) !== "success") {
    return { benign: false, reason: "gate-evidence status is not success" };
  }
  const offenders: string[] = [];
  for (const entry of rollup) {
    if (normalizeStatusCheckRollupStatus([entry]) === "success") continue;
    const name = checkEntryName(entry);
    const conclusion = typeof entry?.conclusion === "string" ? entry.conclusion.toUpperCase() : "";
    // Only a cancelled Gate-evidence JOB check-run (runner or reporter) is the
    // superseded-run artifact this classifier ignores — an explicit two-job
    // allowlist, not LOOP_DERIVED_CI_CHECK_NAMES (which also carries the
    // `gate-evidence` status name), so a cancelled entry named `gate-evidence`
    // can never be waved through as benign.
    if (GATE_EVIDENCE_JOB_CHECK_NAMES.includes(name) && conclusion === "CANCELLED") continue;
    const status = typeof entry?.status === "string" ? entry.status.toUpperCase() : "";
    offenders.push(`${name || "unknown"}=${conclusion || status || "?"}`);
  }
  if (offenders.length > 0) {
    return { benign: false, reason: `non-benign non-success checks present: ${offenders.join(", ")}` };
  }
  return {
    benign: true,
    reason: "no non-success entry other than superseded Gate-evidence job cancellations; gate-evidence status is success",
  };
}

/**
 * Derive a loop-safe CI status from a PR `statusCheckRollup` snapshot: the
 * `LOOP_DERIVED_CI_CHECK_NAMES` entries (the `gate-evidence` status and the
 * workflow's own `gate-evidence-runner` check run) are excluded from the
 * status computation before it can block, and surfaced separately so a
 * genuinely failing check right beside it can never be masked. Every reason
 * gate-evidence can be red (missing draft_gate/pre_approval evidence,
 * unresolved threads, a stale runner) is independently tracked elsewhere in
 * the loop snapshot, so excluding it here loses no real signal: `status`
 * stays a plain "success" (not an "unconfirmed" crediblyGreen) when it is the
 * only excluded failure and everything else is green.
 *
 * @param {Array<object>} rollup
 * @returns {{ status: "success"|"failure"|"pending"|"none", excludedFailureDetails: Array<string> }}
 */
export function deriveLoopCiStatusFromRollup(rollup: unknown): { status: CiStatus; excludedFailureDetails: string[] } {
  const { matched, rest } = partitionEntriesByCheckName(rollup, LOOP_DERIVED_CI_CHECK_NAMES);
  const status = normalizeStatusCheckRollupStatus(rest);
  const excludedFailureDetails = matched.length > 0 && normalizeStatusCheckRollupStatus(matched) === "failure"
    ? [LOOP_DERIVED_CI_CHECK_NAME]
    : [];
  return { status, excludedFailureDetails };
}

// Terminal run conclusions that count as a failure in a list of workflow runs. A conclusion that is neither
// here nor green by `isGreenRun` cannot be read and stays pending.
const FAILURE_RUN_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);

/**
 * Classify the workflow runs of one commit (`gh run list` fields). `noChecks` is the caller's rule for a
 * commit without runs, and `limit` is the most runs its read returns. A list at the limit can be cut, and a
 * completed run without a known conclusion has no result: neither is green. The loop's own Gate evidence
 * runs do not count; `runCount` is every run read.
 */
export function classifyWorkflowRuns(read: readonly { name?: unknown; status?: unknown; conclusion?: unknown }[], { noChecks, limit }: { noChecks: "pending"; limit: number }) {
  const runs = withoutLoopDerivedRuns(read);
  const failedRuns = runs
    .filter((run) => FAILURE_RUN_CONCLUSIONS.has(run?.conclusion as string))
    .map((run) => ({ name: typeof run?.name === "string" ? run.name : "unknown", conclusion: run.conclusion as string }));
  let ciStatus: "success" | "failure" | "pending" = "success";
  if (failedRuns.length > 0) ciStatus = "failure";
  else if (runs.length === 0) ciStatus = noChecks;
  else if (read.length >= limit || runs.some((run) => !isGreenRun(run))) ciStatus = "pending";
  return { ciStatus, failedRuns, runCount: read.length };
}

/** A completed run that needs no fix. */
export const isGreenRun = (run: { status?: unknown; conclusion?: unknown }) => run?.status === "completed" && ["success", "skipped", "neutral"].includes(run.conclusion as string);

/**
 * Classify the rows of `gh pr checks` by their bucket, without the loop's own Gate-evidence rows. `noChecks`
 * is the caller's rule for a head without other checks.
 */
export function classifyPrChecks<Row extends { bucket: string; name?: unknown }>(rows: readonly Row[], { noChecks }: { noChecks: "none" }): { status: "success" | "blocked" | "none"; blocking: Row[] } {
  const { rest: checks } = partitionEntriesByCheckName(rows, LOOP_DERIVED_CI_CHECK_NAMES);
  if (checks.length === 0) return { status: noChecks, blocking: [] };
  const blocking = checks.filter((check) => !["pass", "skipping"].includes(check.bucket));
  return { status: blocking.length === 0 ? "success" : "blocked", blocking };
}
