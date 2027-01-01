import { runChild as defaultRunChild } from "../_cli-primitives.mjs";
import {
  summarizeHeadScopedCheckRunsSignal,
  normalizeHeadScopedCommitStatus,
  partitionEntriesByCheckName,
  LOOP_DERIVED_CI_CHECK_NAME,
  LOOP_DERIVED_CI_CHECK_NAMES,
  actionsJobRunId,
  selectCountedCheckEntries,
} from "@dev-loops/core/loop/copilot-ci-status";

// Failing commit-status contexts (state "failure"/"error"), e.g. CircleCI which
// reports through the status API rather than as check-runs.
function extractFailedStatusContexts(statuses) {
  if (!Array.isArray(statuses)) return [];
  return statuses
    .filter((s) => {
      const state = typeof s?.state === "string" ? s.state.toLowerCase() : "";
      return state === "failure" || state === "error";
    })
    .map((s) => ({
      name: typeof s?.context === "string" && s.context.length > 0 ? s.context : "unknown",
      conclusion: typeof s?.state === "string" ? s.state.toLowerCase() : "",
    }));
}

// `gh api --paginate --slurp` prints an array of page payloads; a single
// payload object is also accepted. Returns the merged `key` array, or null
// when any page lacks it.
function mergePagedArray(payload, key) {
  const pages = Array.isArray(payload) ? payload : [payload];
  if (pages.length === 0 || !pages.every((p) => Array.isArray(p?.[key]))) return null;
  return pages.flatMap((p) => p[key]);
}

function invalidCheckRuns() {
  return {
    ok: false,
    rawCount: null,
    nonLoopDerivedCount: null,
    loopDerivedFailureDetails: [],
    checkStateMismatches: [],
    visibleSignal: null,
    fullSignal: null,
    excludedSignal: null,
  };
}

function invalidStatuses() {
  return {
    ok: false,
    rawCount: null,
    nonLoopDerivedCount: null,
    commitStatus: null,
    excludedFailureDetails: [],
    statusFailures: [],
  };
}

function actionsRunId(detailsUrl) {
  const runId = actionsJobRunId(detailsUrl);
  return runId === null ? {} : { runId };
}

// Parse one `commits/{sha}/check-runs` payload into raw signals.
// The replaced-run rule (`select`) runs first. Then a cancelled run with a same-name
// non-cancelled run is dropped before every signal is computed; `rawCount` keeps it.
// Loop-derived (gate-evidence) entries are partitioned out so the caller's
// wait never blocks on the loop's own derived signal; PR-visible filtering,
// full-set, and hidden ("excluded") signals are computed so each caller can
// retain its own projection. Non-zero exit, unparseable JSON, or a missing
// `check_runs` array all read as `ok: false` (never fabricated empty).
function parseHeadCheckRuns(result, prVisibleCheckNames, select) {
  if (result.code !== 0) return invalidCheckRuns();
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return invalidCheckRuns();
  }
  const allRuns = mergePagedArray(payload, "check_runs");
  if (!allRuns) return invalidCheckRuns();
  const visibleSet = prVisibleCheckNames?.length > 0 ? new Set(prVisibleCheckNames) : null;
  // A hidden check is dropped below, so it must not stand in for its run's pending entry.
  const checkRuns = select(allRuns, (run) => !visibleSet || visibleSet.has(run.name)).entries;

  // A cancelled run with a same-name run that is not cancelled (a duplicate
  // from the other event's workflow run) is superseded; a lone cancelled run stays.
  const namesWithLiveRun = new Set(
    checkRuns.filter((run) => run?.name && run.conclusion !== "cancelled").map((run) => run.name),
  );
  const dedupedRuns = checkRuns.filter((run) => run?.conclusion !== "cancelled" || !namesWithLiveRun.has(run.name));

  const { matched: loopDerivedRuns, rest: nonLoopDerivedRuns } =
    partitionEntriesByCheckName(dedupedRuns, LOOP_DERIVED_CI_CHECK_NAMES);
  const loopDerivedFailureDetails =
    summarizeHeadScopedCheckRunsSignal({ check_runs: loopDerivedRuns }).status === "failure"
      ? [LOOP_DERIVED_CI_CHECK_NAME]
      : [];
  const visibleRuns = visibleSet
    ? nonLoopDerivedRuns.filter((run) => !run.name || visibleSet.has(run.name))
    : nonLoopDerivedRuns;
  const excludedRuns = visibleSet
    ? nonLoopDerivedRuns.filter((run) => run.name && !visibleSet.has(run.name))
    : [];
  return {
    ok: true,
    rawCount: checkRuns.length,
    nonLoopDerivedCount: nonLoopDerivedRuns.length,
    loopDerivedFailureDetails,
    checkStateMismatches: visibleRuns
      .filter((run) => run?.status === "in_progress" && run.conclusion === "success"
        && typeof run.completed_at === "string"
        && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(run.completed_at)
        && Number.isFinite(Date.parse(run.completed_at)))
      .map((run) => ({
        // The Actions run that owns the check (/actions/runs/<id>/job/<id>); omitted for a check Actions does not own.
        ...actionsRunId(run.details_url),
        name: typeof run.name === "string" && run.name.length > 0 ? run.name : "unknown",
        status: run.status,
        conclusion: run.conclusion,
        completed_at: run.completed_at,
        reason: "Check remains pending because GitHub reports it as in_progress despite success and a completion time.",
      })),
    visibleSignal: summarizeHeadScopedCheckRunsSignal({ check_runs: visibleRuns }),
    fullSignal: summarizeHeadScopedCheckRunsSignal({ check_runs: nonLoopDerivedRuns }),
    excludedSignal: summarizeHeadScopedCheckRunsSignal({ check_runs: excludedRuns }),
  };
}

// Parse one `commits/{sha}/status` payload into raw, lossless signals. The same
// gate-evidence loop-derived exclusion is mirrored for the commit-status API.
function parseHeadCommitStatuses(result) {
  if (result.code !== 0) return invalidStatuses();
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return invalidStatuses();
  }
  const allStatuses = mergePagedArray(payload, "statuses");
  if (!allStatuses) return invalidStatuses();

  const { matched: loopDerivedStatuses, rest: nonLoopDerivedStatuses } =
    partitionEntriesByCheckName(allStatuses, LOOP_DERIVED_CI_CHECK_NAME);
  const excludedFailureDetails =
    normalizeHeadScopedCommitStatus({ statuses: loopDerivedStatuses }) === "failure"
      ? [LOOP_DERIVED_CI_CHECK_NAME]
      : [];
  return {
    ok: true,
    rawCount: allStatuses.length,
    nonLoopDerivedCount: nonLoopDerivedStatuses.length,
    commitStatus: normalizeHeadScopedCommitStatus({ statuses: nonLoopDerivedStatuses }),
    excludedFailureDetails,
    statusFailures: extractFailedStatusContexts(nonLoopDerivedStatuses),
  };
}

// A workflow run has a `github-actions` check suite before its first job creates a check run.
// Suites of other apps stay `queued` when the app reports nothing, so they are ignored.
// A failed or unparseable read counts as unfinished: it must never settle a head green.
export async function hasUnfinishedActionsSuite({ repo, headSha }, { env, ghCommand, runChild = defaultRunChild }) {
  const result = await runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/commits/${headSha}/check-suites?per_page=100`], env);
  if (result.code !== 0) return true;
  let suites;
  try {
    suites = mergePagedArray(JSON.parse(result.stdout), "check_suites");
  } catch {
    return true;
  }
  return suites === null || suites.some((suite) => suite?.app?.slug === "github-actions" && suite.status !== "completed");
}

// The head's workflow runs, or null when the list is unreadable.
async function readHeadRuns({ repo, headSha }, { env, ghCommand, runChild = defaultRunChild }) {
  const result = await runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100`], env);
  if (result.code !== 0) return null;
  try {
    return mergePagedArray(JSON.parse(result.stdout), "workflow_runs");
  } catch {
    return null;
  }
}

// Reads the run list (and, when it is unreadable, the check suites) BEFORE the caller reads the checks:
// in the other order a run without checks can fail between the reads and the head reads green.
async function readRunRule(target, deps) {
  const runs = await readHeadRuns(target, deps);
  const unreadable = runs === null && await hasUnfinishedActionsSuite(target, deps) ? [{ status: "in_progress" }] : [];
  return (entries, canShowPending) => {
    const selected = selectCountedCheckEntries(entries, runs, canShowPending);
    return { entries: [...selected.entries, ...unreadable], unfinishedRunIds: selected.unfinishedRunIds };
  };
}

/**
 * The counted `statusCheckRollup` of a PR at `headSha`: the run rule is read first,
 * then the rollup. `rollup` is null when that read fails or the head moved.
 * `rawRollup` is the same read without the rule.
 *
 * @returns {Promise<{ rollup: Array<object>|null, rawRollup: Array<object>|null, unfinishedRunIds: Array<number> }>}
 */
export async function readCountedRollup({ repo, pr, headSha }, { env, ghCommand, runChild = defaultRunChild }) {
  const select = await readRunRule({ repo, headSha }, { env, ghCommand, runChild });
  const result = await runChild(ghCommand, ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,statusCheckRollup"], env);
  let view = null;
  try {
    if (result.code === 0) view = JSON.parse(result.stdout);
  } catch { /* unreadable */ }
  if (view?.headRefOid !== headSha || !Array.isArray(view.statusCheckRollup)) return { rollup: null, rawRollup: null, unfinishedRunIds: [] };
  const { entries, unfinishedRunIds } = select(view.statusCheckRollup);
  return { rollup: entries, rawRollup: view.statusCheckRollup, unfinishedRunIds };
}

/**
 * Read + parse the combined check-runs + commit-status state for one head SHA
 * in a single matching observation (one parallel fetch pair). Provider-agnostic:
 * covers GitHub Actions, CircleCI, and any external commit-status / check-run.
 *
 * Returns only raw signals (the replaced-run rule applies first; then a cancelled
 * run with a same-name non-cancelled run is dropped; `rawCount` keeps it) — validity, counts (raw and
 * loop-derived-excluded), visible/full/hidden signals, commit status,
 * exclusions, and visible check-state mismatches. It does NOT decide
 * pending/success/failure; each caller projects its own terminal classification (fetch-error policy, no-check grace,
 * queued-stall, one-surviving-provider tolerance) from these.
 *
 * @returns {{
 *   checkRuns: { ok: boolean, rawCount: number|null, nonLoopDerivedCount: number|null,
 *     loopDerivedFailureDetails: Array<string>, visibleSignal: object|null,
 *     fullSignal: object|null, excludedSignal: object|null,
 *     checkStateMismatches: Array<{ runId?: number, name: string, status: string, conclusion: string, completed_at: string, reason: string }> },
 *   statuses: { ok: boolean, rawCount: number|null, nonLoopDerivedCount: number|null,
 *     commitStatus: ("success"|"failure"|"pending"|"none")|null,
 *     excludedFailureDetails: Array<string>, statusFailures: Array<{ name: string, conclusion: string }> }
 * }}
 */
export async function observeHeadCiSignals(
  { repo, headSha, prVisibleCheckNames },
  { env, ghCommand, runChild = defaultRunChild },
) {
  const select = await readRunRule({ repo, headSha }, { env, ghCommand, runChild });
  const [checkRunsResult, statusesResult] = await Promise.all([
    runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/commits/${headSha}/check-runs?per_page=100`], env),
    runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/commits/${headSha}/status?per_page=100`], env),
  ]);
  return {
    checkRuns: parseHeadCheckRuns(checkRunsResult, prVisibleCheckNames, select),
    statuses: parseHeadCommitStatuses(statusesResult),
  };
}
