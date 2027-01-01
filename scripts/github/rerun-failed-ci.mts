#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, runChild as defaultRunChild, shellQuote } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { rerunWorkflowRun } from "@dev-loops/core/github/pr-writes";
import { listRunJobs, readRun, type RunJob } from "@dev-loops/core/github/ci-reads";
import { observeHeadCiSignals } from "./observe-head-ci.mts";
import { isGreenRun, withoutLoopDerivedRuns } from "@dev-loops/core/loop/copilot-ci-status";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

export const SMOKE_JOB_NAMES = Object.freeze(["viewer-smoke", "deck-smoke", "article-smoke"]);
export const DEFAULT_MAX_ATTEMPTS = 3;
// GitHub never reports `timed_out` for an Actions job. A job past its timeout-minutes is `cancelled` with
// "The job has exceeded the maximum execution time of 20m0s"; a step past its timeout-minutes fails the job
// (`failure`) with "The action '<step>' has timed out after 10 minutes." Only the annotation tells a timeout apart.
const TIMEOUT_ANNOTATION = /has exceeded the maximum execution time|The action '.*' has timed out after|^The action has timed out\.$/;
// The `verify` aggregator (ci.yml, if: always()) fails whenever a smoke job fails; it is a dependent, never a cause.
const AGGREGATOR_JOB_NAME = "verify";
const HEAD_SHA = /^[0-9a-f]{40}$/;

/** True when the attempt is a positive integer below the cap; a missing or non-numeric attempt fails closed. */
export const isRerunnableAttempt = (attempt: unknown) => typeof attempt === "number" && Number.isInteger(attempt) && attempt >= 1 && attempt < DEFAULT_MAX_ATTEMPTS;

// The failed names that decide smoke-only: the aggregator is ignored.
const causeNames = (names: string[]) => names.filter((name) => name !== AGGREGATOR_JOB_NAME);

/**
 * True when no failed check name is a non-smoke job: the cheap pre-filter before the live timeout read.
 * A lone failed `verify` passes: wait-pr-checks drops a `cancelled` job-timeout smoke job from failedChecks,
 * so only the live read (isSmokeTimeoutOnlyRun) can tell that shape apart from another verify failure.
 */
export function isSmokeOnly(failedChecks: unknown) {
  const names: string[] = Array.isArray(failedChecks) ? failedChecks.map((c) => c?.name) : [];
  return names.length > 0 && causeNames(names).every((name) => SMOKE_JOB_NAMES.includes(name));
}

// Wall-clock budget; the headroom under WAIT_CAP_MS (GATE-EXEC-BOUNDED-WAIT-CAP) covers the post-wait gh reads and the re-run call.
const WAIT_BUDGET_MS = 120_000;
const WAIT_INTERVAL_MS = 10_000;

interface Runtime {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  waitBudgetMs?: number;
  waitIntervalMs?: number;
}

/** The pull request head to act on; `runId` names one run of it. */
interface Target {
  repo: string;
  pr?: string | number;
  headSha: string;
  runId?: string | number;
  checkStateMismatch?: boolean;
  jobs?: string[];
  reason?: string;
}

interface Options extends OutputOptions, Target {
  pr: string;
  runId?: string;
  checkStateMismatch: boolean;
  jobs: string[];
}

/** The fields of `RUN_FIELDS`; `notGreen` rides on an unsettled candidate. */
interface CiRun {
  databaseId: number;
  status: string;
  conclusion: string;
  attempt: number;
  headSha?: string;
  workflowName?: string;
  workflowDatabaseId?: number;
  notGreen?: CiRun[];
}

interface RunTarget {
  repo: string;
  runId: number | string;
}

/** Polls the head's run (see findHeadCiRun) until it is completed or the wall-clock budget ends; returns the last read. */
export async function waitForHeadCiRun(options: Target, runtime: Runtime = {}) {
  const { sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, waitBudgetMs = WAIT_BUDGET_MS, waitIntervalMs = WAIT_INTERVAL_MS } = runtime;
  const startedAt = now();
  let run = await findHeadCiRun(options, runtime);
  while (run && run.status !== "completed" && now() - startedAt + waitIntervalMs <= waitBudgetMs) {
    await sleep(waitIntervalMs);
    run = await findHeadCiRun(options, runtime);
  }
  return run;
}

async function ghJson(args: string[], { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: Runtime, what: string) {
  const result = await runChild(ghCommand, args, env);
  if (result.code !== 0) throw new Error(`Failed to read ${what}: ${result.stderr.trim() || `exit code ${result.code}`}`);
  return JSON.parse(result.stdout || "null");
}

const RUN_FIELDS = "databaseId,status,conclusion,attempt,headSha,workflowName,workflowDatabaseId";

// --check-state-mismatch requires --run-id, so its recovery is a fresh wait read, not the run-id-less rerun command.
const noRun = (what: string, options: Target) => options.checkStateMismatch
  ? refuse(`no_run: ${what}; run wait-pr-checks.mjs for a fresh read`, waitRecovery(options))
  : refuse(`no_run: ${what}; drop --run-id to look the run up from the head`, rerunCommand(options));

/**
 * The run to act on at the head ({ databaseId, status, conclusion, attempt }), or undefined when the head has none.
 * With runId: that run, which must belong to the head. Without: the newest run of each workflow, the loop's own Gate
 * evidence runs left out; the one not-green run, or the newest run when all are green. Two or more not-green runs
 * refuse ambiguous_run.
 */

export async function findHeadCiRun(options: Target, runtime: Runtime = {}): Promise<CiRun | undefined> {
  const { repo, headSha, runId } = options;
  if (runId) {
    const run = await readRun({ repo, runId }, { env: runtime.env })
      .catch((error: Error & { status?: number }) => { throw error.status === 404 ? noRun(`CI run ${runId} does not exist in ${repo}`, options) : new Error(`Failed to read CI run ${runId}: ${error.message}`); }) as CiRun;
    if (run?.headSha !== headSha) throw noRun(`CI run ${runId} belongs to head ${run?.headSha}, not ${headSha}`, options);
    return run;
  }
  const runs = withoutLoopDerivedRuns<CiRun>(await ghJson(["run", "list", "--repo", repo, "--commit", headSha, "--limit", "100", "--json", RUN_FIELDS], runtime, `CI runs for ${headSha}`) ?? []);
  // gh lists newest first, so the first run seen per workflow is its newest. A run without workflow fields shares one key.
  const newest = new Map<number | string | undefined, CiRun>();
  for (const run of runs) { const key = run.workflowDatabaseId ?? run.workflowName; if (!newest.has(key)) newest.set(key, run); }
  const notGreen = [...newest.values()].filter((run) => !isGreenRun(run));
  // One non-cancelled run beside cancelled ones (cancelled by concurrency) is the candidate; cancelled stays a candidate otherwise.
  const notCancelled = notGreen.filter((run) => run.conclusion !== "cancelled");
  const open = notCancelled.length === 1 ? notCancelled : notGreen;
  // An unsettled run is returned first so the bounded wait runs before the ambiguity count; it carries the not-green
  // runs so rerunFailedCi can count them when the wait ends with the run still unsettled.
  const unsettled = open.find((run) => run.status !== "completed");
  if (unsettled) return { ...unsettled, notGreen: open };
  if (open.length > 1) throw ambiguousRun(options, open);
  return open[0] ?? runs[0];
}

const ambiguousRun = (options: Target, open: CiRun[]) => refuse(`ambiguous_run: ${open.length} workflows are not green at head ${options.headSha}: ${open.map((run) => `run ${run.databaseId} (${run.workflowName})`).join(", ")}; pick one with --run-id`, rerunCommand(options, "<run id>"));

/** The run's failed jobs, the verify aggregator excepted. */
export async function failedCauseJobs({ repo, runId }: RunTarget, { env }: Runtime = {}): Promise<RunJob[]> {
  const jobs = await listRunJobs({ repo, runId }, { env })
    .catch((error: Error) => { throw new Error(`Failed to read jobs of CI run ${runId}: ${error.message}`); });
  return jobs.filter((job) => (job?.conclusion === "failure" || job?.conclusion === "cancelled") && job.name !== AGGREGATOR_JOB_NAME);
}

/** True when the run has failed jobs and every one is a smoke job carrying a GitHub timeout annotation. */
export async function isSmokeTimeoutOnlyRun({ repo, runId, causes: readCauses }: RunTarget & { causes?: RunJob[] | null }, runtime: Runtime = {}) {
  const causes = readCauses ?? await failedCauseJobs({ repo, runId }, runtime);
  if (causes.length === 0 || !causes.every((job) => SMOKE_JOB_NAMES.includes(job.name))) return false;
  for (const job of causes) {
    const annotations: ({ annotation_level?: string; message?: string } | null)[] = await ghJson(["api", `repos/${repo}/check-runs/${job.databaseId}/annotations?per_page=100`], runtime, `annotations of job ${job.databaseId}`) ?? [];
    if (!annotations.some((a) => a?.annotation_level === "failure" && TIMEOUT_ANNOTATION.test(a.message ?? ""))) return false;
  }
  return true;
}

// Recovery commands for the refusals (RECOVERY-COMMAND-REQUIRED): a fresh CI read, or the ci-failure fixer order.
const waitRecovery = ({ repo, pr }: Target) => `dev-loops-run scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr}`;
const fixerRecovery = ({ repo, pr, headSha }: Target) => `dev-loops-run scripts/loop/emit-fixer-work-order.mjs --harness <claude|pi|codex> --repo ${repo} --pr ${pr} --head-sha ${headSha} --phase full --ci-file <wait-pr-checks JSON path>`;
const refuse = (message: string, recovery: string) => Object.assign(new Error(message), { recovery });
/** This script's own command line for the caller's options; runId names the run to act on. */
export const rerunCommand = ({ repo, pr, headSha, jobs = [], reason, checkStateMismatch }: Target, runId?: string | number) => `dev-loops-run scripts/github/rerun-failed-ci.mjs --repo ${repo} --pr ${pr} --head-sha ${headSha}${runId ? ` --run-id ${runId}` : ""}${checkStateMismatch ? " --check-state-mismatch" : ""}${jobs.map((job) => ` --job ${shellQuote(job)}`).join("")}${reason ? ` --reason ${shellQuote(reason)}` : ""}`;

const USAGE = `Usage: rerun-failed-ci.mjs --repo <owner/name> --pr <number> --head-sha <sha> [--run-id <id>] [--job <failed job name> ... --reason <text>] [--check-state-mismatch]
Sanctioned re-run of the failed jobs of a PR head's completed CI run
(gh run rerun --failed), or of the whole completed green run with --check-state-mismatch. Recovery for a timed-out smoke job (issue 3251).
The run is the head's not-green newest run across all workflows, or the run named by --run-id (it must belong to the head).
Without --run-id the loop's own "Gate evidence" runs are left out.
Two or more not-green workflows at the head refuse ambiguous_run; repeat the command with --run-id.
Waits up to ${WAIT_BUDGET_MS / 1000}s for an in-progress run to complete (a red head does not end that run).
Refuses a run still in progress after the wait, without --job a run whose failed jobs are not all
smoke jobs with a GitHub timeout annotation, and a run that has reached
attempt ${DEFAULT_MAX_ATTEMPTS}; the attempt count is the run's own attempt number.
With --job (repeatable) and --reason, a fixer that found no defect re-runs a non-smoke failure: the named jobs must equal the run's failed jobs, verify excepted.
With --check-state-mismatch (needs --run-id, excludes --job and --reason; issue 4090), the wait-pr-checks "recovery" for a
check GitHub reports in_progress with a success conclusion: the run must be completed green, a fresh read of the head's
check runs must still show such a check owned by that run, and the whole run is re-run (gh run rerun, no --failed).
Run it once per head, then wait again.
Output (stdout, JSON): { "ok": true, "action": "rerun", "runId": N, "attempt": N, "jobs": [...], "reason": "..." } (jobs and reason only with --job)
  With --check-state-mismatch: { "ok": true, "action": "rerun", "runId": N, "attempt": N, "checkStateMismatches": ["<check name>", ...] }
Refusals (stderr JSON, exit 1, each with a recovery command): no_run, ambiguous_run, run_in_progress, run_succeeded, attempt_cap, not_smoke_timeout, job_mismatch, run_not_green and no_check_state_mismatch (--check-state-mismatch only).
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Re-run requested
  1  Refusal, argument error or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  "head-sha": { type: "string" },
  "run-id": { type: "string" },
  "check-state-mismatch": { type: "boolean", inline: "ignore" },
  job: { type: "string", multiple: true },
  reason: { type: "string", multiple: true },
};

interface Parsed extends OutputOptions {
  repo?: string;
  pr?: string;
  headSha?: string;
  runId?: string;
  checkStateMismatch?: boolean;
  job?: string[];
  reason?: string[];
}

export function parseRerunFailedCiCliArgs(argv: readonly string[]) {
  const { repo, pr, headSha, runId, job = [], reason = [], ...rest } = parseCommandArgs<Parsed>(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u });
  const options: Options = { help: false, checkStateMismatch: false, ...rest, repo: repo?.trim() ?? "", pr: pr?.trim() ?? "", headSha: headSha?.trim() ?? "", runId: runId?.trim(), jobs: job.map((name) => name.trim()), reason: reason[0]?.trim() };
  // The runner reads only `help` of a help call.
  if (options.help) return options;
  if (reason.length > 1) throw parseError("--reason given twice");
  if (options.jobs.includes("") || options.reason === "") throw parseError("--job and --reason need non-empty values");
  if (!options.repo || !options.pr || !options.headSha) throw parseError("rerun-failed-ci requires --repo, --pr and --head-sha");
  if ((options.jobs.length > 0) !== Boolean(options.reason)) throw parseError("--job and --reason go together");
  if (options.checkStateMismatch && (options.runId === undefined || options.jobs.length > 0 || options.reason)) throw parseError("--check-state-mismatch needs --run-id and excludes --job and --reason");
  if (!/^[1-9]\d*$/.test(options.pr)) throw parseError("--pr must be a positive integer");
  if (!HEAD_SHA.test(options.headSha)) throw parseError("--head-sha must be a full 40-character lowercase hex commit SHA");
  if (options.runId !== undefined && !/^[1-9]\d*$/.test(options.runId)) throw parseError("--run-id must be a positive integer");
  parseRepoSlug(options.repo);
  return options;
}

// A green run whose check run GitHub still reports in_progress: re-read the head's check runs, then re-run the whole run.
async function rerunCheckStateMismatch(options: Target, run: CiRun, runtime: Runtime) {
  const { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = runtime;
  if (!isGreenRun(run)) throw refuse(`run_not_green: CI run ${run.databaseId} concluded ${run.conclusion}, so no check is stuck; run wait-pr-checks.mjs for a fresh read and take the fixer route for a red head`, waitRecovery(options));
  if (!isRerunnableAttempt(run.attempt)) throw refuse(`attempt_cap: CI run ${run.databaseId} is at attempt ${run.attempt} of ${DEFAULT_MAX_ATTEMPTS}; the mismatch persists after re-runs`, `operator: re-run CI run ${run.databaseId} in the GitHub UI after checking the stuck check`);
  const { checkRuns } = await observeHeadCiSignals({ repo: options.repo, headSha: options.headSha }, { env, ghCommand, runChild });
  if (!checkRuns.ok) throw refuse(`no_check_state_mismatch: the check-run read of head ${options.headSha} failed, so no mismatch for CI run ${run.databaseId} is confirmed; run wait-pr-checks.mjs for a fresh read`, waitRecovery(options));
  const names = checkRuns.checkStateMismatches.filter((entry) => entry.runId === run.databaseId).map((entry) => entry.name);
  if (names.length === 0) throw refuse(`no_check_state_mismatch: a fresh read of head ${options.headSha} shows no in_progress check with a success conclusion in CI run ${run.databaseId}; run wait-pr-checks.mjs for a fresh read`, waitRecovery(options));
  await rerunWorkflowRun({ repo: options.repo, runId: run.databaseId }, { env, ghCommand, runChild });
  return { ok: true, action: "rerun", runId: run.databaseId, attempt: run.attempt + 1, checkStateMismatches: names };
}

export async function rerunFailedCi(options: Target, runtime: Runtime = {}) {
  const { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = runtime;
  const run = await waitForHeadCiRun(options, runtime);
  if (!run) throw refuse(`no_run: no CI run found for head ${options.headSha}; run wait-pr-checks.mjs for a fresh read`, waitRecovery(options));
  if (run.status !== "completed" && run.notGreen && run.notGreen.length > 1) throw ambiguousRun(options, run.notGreen);
  if (run.status !== "completed") throw refuse(`run_in_progress: CI run ${run.databaseId} is still ${run.status} after waiting up to ${(runtime.waitBudgetMs ?? WAIT_BUDGET_MS) / 1000}s; run wait-pr-checks.mjs once, then emit again`, waitRecovery(options));
  if (options.checkStateMismatch) return rerunCheckStateMismatch(options, run, runtime);
  if (isGreenRun(run)) throw refuse(`run_succeeded: CI run ${run.databaseId} completed green with no failed job; run wait-pr-checks.mjs for a fresh read and do not emit a ci-failure fixer order`, waitRecovery(options));
  if (!isRerunnableAttempt(run.attempt)) throw refuse(`attempt_cap: CI run ${run.databaseId} is at attempt ${run.attempt} of ${DEFAULT_MAX_ATTEMPTS}; emit the ci-failure fixer order instead`, fixerRecovery(options));
  if (options.jobs?.length) {
    const failed = new Set((await failedCauseJobs({ repo: options.repo, runId: run.databaseId }, runtime)).map((job) => job.name));
    const named = new Set(options.jobs);
    if (failed.size !== named.size || ![...failed].every((name) => named.has(name))) throw refuse(`job_mismatch: CI run ${run.databaseId} failed jobs ${JSON.stringify([...failed])} differ from the named jobs ${JSON.stringify([...named])}; name every failed job once, or emit the ci-failure fixer order`, fixerRecovery(options));
  } else if (!await isSmokeTimeoutOnlyRun({ repo: options.repo, runId: run.databaseId }, runtime)) throw refuse(`not_smoke_timeout: CI run ${run.databaseId} has a failed job that is not a timed-out smoke job; emit the ci-failure fixer order instead; a fixer that found no defect re-runs it with --job <name> --reason <text>`, fixerRecovery(options));
  await rerunWorkflowRun({ repo: options.repo, runId: run.databaseId, failedOnly: true }, { env, ghCommand, runChild });
  return { ok: true, action: "rerun", runId: run.databaseId, attempt: run.attempt + 1, ...(options.jobs?.length ? { jobs: options.jobs, reason: options.reason } : {}) };
}

const formatError = (error: unknown) => formatCliError(error, { usage: USAGE });

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof rerunFailedCi>>, Runtime> = {
  usage: `${USAGE}\n`,
  parse: parseRerunFailedCiCliArgs,
  operate: rerunFailedCi,
  formatArgumentError: formatError,
  formatError,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Runtime) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
