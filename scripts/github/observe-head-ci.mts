import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import {
  summarizeHeadScopedCheckRunsSignal,
  normalizeHeadScopedCommitStatus,
  partitionEntriesByCheckName,
  LOOP_DERIVED_CI_CHECK_NAME,
  LOOP_DERIVED_CI_CHECK_NAMES,
  actionsJobRunId,
  selectCountedCheckEntries,
} from "@dev-loops/core/loop/copilot-ci-status";
import { readHeadCheckSuites, readHeadCi, readHeadWorkflowRuns, readPrRollup } from "@dev-loops/core/github/ci-reads";

// The fields of a REST check run and commit status that the signals read.
interface CheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
  completed_at?: string | null;
  details_url?: unknown;
}

interface CommitStatusRow {
  state?: unknown;
  context?: unknown;
}

/** A `runChild` of a caller that counts its GitHub calls. */
export type CountedRunChild = typeof defaultRunChild & { countCalls?: (count: number) => void };

interface ReadRuntime {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: CountedRunChild;
  signal?: AbortSignal;
}

type HeadTarget = { repo: string; headSha: string };
// The counted entries of one head, as `selectCountedCheckEntries` returns them.
type SelectEntries = (entries: unknown, canShowPending?: (entry: any) => boolean) => { entries: any[]; unfinishedRunIds: number[] };

// Failing commit-status contexts (state "failure"/"error"), e.g. CircleCI which
// reports through the status API rather than as check-runs.
function extractFailedStatusContexts(statuses: CommitStatusRow[]) {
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

function invalidCheckRuns() {
  return {
    ok: false as const,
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
    ok: false as const,
    rawCount: null,
    nonLoopDerivedCount: null,
    commitStatus: null,
    excludedFailureDetails: [],
    statusFailures: [],
  };
}

// `{ runId }` from an Actions job URL, else `{}` (a check Actions does not own).
function actionsRunId(detailsUrl: unknown): { runId?: number } {
  const runId = actionsJobRunId(detailsUrl);
  return runId === null ? {} : { runId };
}

// Turn one head's check runs (null: failed read) into raw signals.
// The replaced-run rule (`select`) runs first. Then a cancelled run with a same-name
// non-cancelled run is dropped before every signal is computed; `rawCount` keeps it.
// Loop-derived (gate-evidence) entries are partitioned out so the caller's
// wait never blocks on the loop's own derived signal; PR-visible filtering,
// full-set, and hidden ("excluded") signals are computed so each caller can
// retain its own projection. A failed read is `ok: false` (never fabricated empty).
function parseHeadCheckRuns(allRuns: CheckRun[] | null, prVisibleCheckNames: string[] | null | undefined, select: SelectEntries) {
  if (!allRuns) return invalidCheckRuns();
  const visibleSet = prVisibleCheckNames?.length ? new Set(prVisibleCheckNames) : null;
  // A hidden check is dropped below, so it must not stand in for its run's pending entry.
  const checkRuns: CheckRun[] = select(allRuns, (run) => !visibleSet || visibleSet.has(run.name)).entries;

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
    ok: true as const,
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

// Turn one head's commit statuses (null: failed read) into raw, lossless signals. The same
// gate-evidence loop-derived exclusion is mirrored for the commit-status API.
function parseHeadCommitStatuses(allStatuses: CommitStatusRow[] | null) {
  if (!allStatuses) return invalidStatuses();

  const { matched: loopDerivedStatuses, rest: nonLoopDerivedStatuses } =
    partitionEntriesByCheckName(allStatuses, LOOP_DERIVED_CI_CHECK_NAME);
  const excludedFailureDetails =
    normalizeHeadScopedCommitStatus({ statuses: loopDerivedStatuses }) === "failure"
      ? [LOOP_DERIVED_CI_CHECK_NAME]
      : [];
  return {
    ok: true as const,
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
export async function hasUnfinishedActionsSuite({ repo, headSha }: HeadTarget, { env, runChild = defaultRunChild, signal }: ReadRuntime) {
  runChild.countCalls?.(1);
  const suites = await readHeadCheckSuites({ repo, headSha }, { env, signal });
  return suites === null || suites.some((suite: { app?: { slug?: string }; status?: string } | null) => suite?.app?.slug === "github-actions" && suite.status !== "completed");
}

// Reads the run list (and, when it is unreadable, the check suites) BEFORE the caller reads the checks:
// in the other order a run without checks can fail between the reads and the head reads green.
async function readRunRule(target: HeadTarget, deps: ReadRuntime): Promise<SelectEntries> {
  const { env, runChild = defaultRunChild as CountedRunChild, signal } = deps;
  runChild.countCalls?.(1);
  const runs = await readHeadWorkflowRuns(target, { env, signal });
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
 */
export async function readCountedRollup(
  { repo, pr, headSha }: HeadTarget & { pr: number },
  deps: ReadRuntime & { read?: typeof readPrRollup },
) {
  const { env, runChild = defaultRunChild as CountedRunChild, signal, read = readPrRollup } = deps;
  const select = await readRunRule({ repo, headSha }, deps);
  runChild.countCalls?.(1);
  const view = await read({ repo, pr, fields: "headRefOid,statusCheckRollup" }, { env, signal }).then((answer) => answer.pr, () => null);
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
  { repo, headSha, prVisibleCheckNames }: { repo: string; headSha: string; prVisibleCheckNames?: string[] | null },
  { env, runChild = defaultRunChild }: ReadRuntime,
) {
  const select = await readRunRule({ repo, headSha }, { env, runChild });
  // The reads start no child. A caller that counts its GitHub calls hangs `countCalls` on its `runChild`.
  runChild.countCalls?.(2);
  const { checkRuns, statuses } = await readHeadCi({ repo, headSha }, { env });
  return {
    checkRuns: parseHeadCheckRuns(checkRuns, prVisibleCheckNames, select),
    statuses: parseHeadCommitStatuses(statuses),
  };
}
