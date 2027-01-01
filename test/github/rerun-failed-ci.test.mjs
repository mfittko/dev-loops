import assert from "node:assert/strict";
import { test } from "bun:test";
import { makeGhMock, useGhBridge } from "../_helpers.mjs";
import { DEFAULT_MAX_ATTEMPTS, isRerunnableAttempt, isSmokeOnly, isSmokeTimeoutOnlyRun, parseRerunFailedCiCliArgs, rerunFailedCi } from "../../scripts/github/rerun-failed-ci.mts";

// Annotation texts GitHub writes on a real timeout (issue 3251): a job past timeout-minutes concludes `cancelled`,
// a step past timeout-minutes fails the job with conclusion `failure`. GitHub never reports `timed_out` for a job.
const JOB_TIMEOUT = "The job has exceeded the maximum execution time of 20m0s";
const RUNNER_JOB_TIMEOUT = "The job running on runner GitHub Actions 2 has exceeded the maximum execution time of 45 minutes.";
const STEP_TIMEOUT = "The action 'Set up Playwright WebKit' has timed out after 10 minutes.";
const BARE_STEP_TIMEOUT = "The action has timed out.";

const opts = { repo: "owner/repo", pr: "7", headSha: "a".repeat(40) };
const waitRecovery = "dev-loops-run scripts/github/wait-pr-checks.mjs --repo owner/repo --pr 7";
const fixerRecovery = `dev-loops-run scripts/loop/emit-fixer-work-order.mjs --harness <claude|pi|codex> --repo owner/repo --pr 7 --head-sha ${"a".repeat(40)} --phase full --ci-file <wait-pr-checks JSON path>`;
const list = (over = {}) => ({ assertArgs: ["list"], stdout: JSON.stringify([{ databaseId: 99, status: "completed", attempt: 1, ...over }]) });
const jobs = (...entries) => ({ assertArgs: ["view", "99"], stdout: JSON.stringify({ jobs: [{ databaseId: 5, name: "build (24)", conclusion: "success" }, ...entries] }) });
const annotations = (id, message) => ({ assertArgs: ["api", `repos/owner/repo/check-runs/${id}/annotations?per_page=100`], stdout: JSON.stringify([{ annotation_level: "failure", message }, { annotation_level: "failure", message: "The operation was canceled." }]) });
const verifyFailed = { databaseId: 20, name: "verify", conclusion: "failure" };
const shard = { databaseId: 13, name: "test (shard 2)", conclusion: "failure" };
const NAMED = { jobs: ["test (shard 2)"], reason: "flake: no defect" };
const run = async (entries, extra = {}) => {
  const { runChild, calls } = makeGhMock(entries);
  let clock = 0; // fake wall clock: only sleeping advances it
  return { calls, call: () => rerunFailedCi({ ...opts, ...extra }, { env: {}, runChild, now: () => clock, sleep: async (ms) => { clock += ms; }, waitBudgetMs: 10_000, waitIntervalMs: 10_000 }) };
};

test("re-runs the failed jobs of a completed run whose only failure is a timed-out smoke job", async () => {
  const { call, calls } = await run([list(), jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }), annotations(11, JOB_TIMEOUT), { assertArgs: ["rerun", "99", "--failed"], stdout: "" }]);
  assert.deepEqual(await call(), { ok: true, action: "rerun", runId: 99, attempt: 2 });
  assert.equal(calls.length, 4);
});

test("the verify aggregator failing beside a timed-out smoke job still re-runs, and its annotations are never read", async () => {
  const { call, calls } = await run([list(), jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }, verifyFailed), annotations(11, RUNNER_JOB_TIMEOUT), { assertArgs: ["rerun", "99", "--failed"], stdout: "" }]);
  assert.deepEqual(await call(), { ok: true, action: "rerun", runId: 99, attempt: 2 });
  assert.equal(calls.length, 4);
});

test("refuses a run still in progress after the bounded wait, without a re-run call", async () => {
  const { call, calls } = await run([list({ status: "in_progress" }), list({ status: "in_progress" })]);
  await assert.rejects(call(), (error) => /run_in_progress.*run wait-pr-checks\.mjs once/.test(error.message) && error.recovery === waitRecovery);
  assert.equal(calls.length, 2);
});

test("waits for an in-progress run to complete, then re-runs its timed-out smoke job", async () => {
  const { call, calls } = await run([list({ status: "in_progress" }), list(), jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "failure" }), annotations(11, STEP_TIMEOUT), { assertArgs: ["rerun", "99", "--failed"], stdout: "" }]);
  assert.deepEqual(await call(), { ok: true, action: "rerun", runId: 99, attempt: 2 });
  assert.equal(calls.length, 5);
});

test("an in-progress run that completes green refuses run_succeeded, not the fixer route, without a re-run call", async () => {
  const { call, calls } = await run([list({ status: "in_progress" }), list({ attempt: 2, conclusion: "success" })]);
  await assert.rejects(call(), (error) => /run_succeeded.*wait-pr-checks/.test(error.message) && error.recovery === waitRecovery);
  assert.equal(calls.length, 2);
});

test("refuses at the per-head attempt cap, without a re-run call", async () => {
  const { call, calls } = await run([list({ attempt: 3 })]);
  await assert.rejects(call(), (error) => /attempt_cap.*emit the ci-failure fixer order instead/.test(error.message) && !/escalate/.test(error.message) && error.recovery === fixerRecovery);
  assert.equal(calls.length, 1);
});

test("refuses a run with no numeric attempt, without a re-run call", async () => {
  const { call, calls } = await run([{ assertArgs: ["list"], stdout: JSON.stringify([{ databaseId: 99, status: "completed" }]) }]);
  await assert.rejects(call(), /attempt_cap/);
  assert.equal(calls.length, 1);
});

test("the attempt predicate accepts 1 and 2 and fails closed on the cap, zero and non-numeric values", () => {
  for (const attempt of [1, 2]) assert.equal(isRerunnableAttempt(attempt), true, String(attempt));
  for (const attempt of [DEFAULT_MAX_ATTEMPTS, 4, undefined, null, "2", 0]) assert.equal(isRerunnableAttempt(attempt), false, String(attempt));
});

test("the wait budget is wall time: gh call time counts, so fewer intervals are slept than a sleep-only count allows", async () => {
  const { runChild, calls } = makeGhMock([list({ status: "in_progress" }), list({ status: "in_progress" }), list({ status: "in_progress" })]);
  let clock = 0;
  let sleeps = 0;
  const timedRunChild = useGhBridge(async (...args) => { clock += 4_000; return runChild(...args); });
  const call = rerunFailedCi(opts, { env: {}, runChild: timedRunChild, now: () => clock, sleep: async (ms) => { sleeps += 1; clock += ms; }, waitBudgetMs: 30_000, waitIntervalMs: 10_000 });
  await assert.rejects(call, /run_in_progress/);
  assert.equal(sleeps, 2); // a sleep-only count would allow 3
  assert.equal(calls.length, 3);
});

test("refuses a smoke failure without a timeout annotation, without a re-run call", async () => {
  const { call, calls } = await run([list(), jobs({ databaseId: 11, name: "deck-smoke", conclusion: "failure" }), annotations(11, "Process completed with exit code 1.")]);
  await assert.rejects(call(), (error) => /not_smoke_timeout/.test(error.message) && /--job <name> --reason <text>/.test(error.message) && error.recovery === fixerRecovery);
  assert.equal(calls.length, 3);
});

test("re-runs a named failed build (24) job beside a failed verify, without reading annotations", async () => {
  const buildJobs = { assertArgs: ["view", "99"], stdout: JSON.stringify({ jobs: [{ databaseId: 5, name: "build (24)", conclusion: "failure" }, verifyFailed] }) };
  const { call, calls } = await run([list(), buildJobs, { assertArgs: ["rerun", "99", "--failed"], stdout: "" }], { jobs: ["build (24)"], reason: "flake: no defect" });
  assert.deepEqual(await call(), { ok: true, action: "rerun", runId: 99, attempt: 2, jobs: ["build (24)"], reason: "flake: no defect" });
  assert.equal(calls.length, 3);
});

test("two failed jobs with the same name are covered by naming it once", async () => {
  const twin = { databaseId: 14, name: "test (shard 2)", conclusion: "failure" };
  const { call, calls } = await run([list(), jobs(shard, twin), { assertArgs: ["rerun", "99", "--failed"], stdout: "" }], NAMED);
  assert.equal((await call()).action, "rerun");
  assert.equal(calls.length, 3);
});

test("a named job at the attempt cap refuses attempt_cap, without a re-run call", async () => {
  const { call, calls } = await run([list({ attempt: 3 })], NAMED);
  await assert.rejects(call(), (error) => /attempt_cap/.test(error.message) && error.recovery === fixerRecovery);
  assert.equal(calls.length, 1);
});

test("a named set that misses a failed job refuses job_mismatch, without a re-run call", async () => {
  const { call, calls } = await run([list(), jobs(shard, { databaseId: 14, name: "lint", conclusion: "failure" })], NAMED);
  await assert.rejects(call(), (error) => /^job_mismatch: .*\["test \(shard 2\)","lint"\]/.test(error.message) && error.recovery === fixerRecovery);
  assert.equal(calls.length, 2);
});

test("a named job that did not fail refuses job_mismatch", async () => {
  const { call, calls } = await run([list(), jobs(verifyFailed)], NAMED);
  await assert.rejects(call(), (error) => /^job_mismatch/.test(error.message) && error.recovery === fixerRecovery);
  assert.equal(calls.length, 2);
});

test("refuses when the head has no run, with the stable no_run token", async () => {
  const { call } = await run([{ stdout: "[]" }]);
  await assert.rejects(call(), (error) => /^no_run: no CI run/.test(error.message) && error.recovery === waitRecovery);
});

test("a failed run list read or annotation read names what was read and makes no re-run call", async () => {
  const failed = (stderr, args) => ({ exitCode: 1, stderr, assertArgs: args });
  for (const [entries, message] of [
    [[failed("HTTP 502", ["list"])], /^Failed to read CI runs for a{40}: .*HTTP 502/],
    [[list(), jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }), failed("HTTP 403", ["api"])], /^Failed to read annotations of job 11: .*HTTP 403/],
  ]) {
    const { call, calls } = await run(entries);
    await assert.rejects(call(), (error) => message.test(error.message));
    assert.ok(calls.every((entry) => !entry.includes?.("rerun")));
  }
});

test("parses args, requires --repo, --pr and --head-sha, and rejects a head that is not a full 40-hex SHA", () => {
  const sha = "a".repeat(40);
  assert.throws(() => parseRerunFailedCiCliArgs(["--repo", "o/r"]), /requires --repo, --pr and --head-sha/);
  assert.throws(() => parseRerunFailedCiCliArgs(["--repo", "o/r", "--pr", "7", "--head-sha", sha, "--max-attempts", "2"]), /Unknown argument: --max-attempts/);
  assert.equal(parseRerunFailedCiCliArgs(["--repo", "o/r", "--pr", "7", "--head-sha", sha]).headSha, sha);
  const base = ["--repo", "o/r", "--pr", "7", "--head-sha", sha];
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--job", "x"]), /--job and --reason go together/);
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--reason", "y"]), /--job and --reason go together/);
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--job", "  ", "--reason", "y"]), /need non-empty values/);
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--job", "a", "--reason", "  "]), /need non-empty values/);
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--job", "a", "--reason", "x", "--reason", "y"]), /--reason given twice/);
  const named = parseRerunFailedCiCliArgs([...base, "--job", "a", "--job", "b", "--reason", "y"]);
  assert.deepEqual([named.jobs, named.reason], [["a", "b"], "y"]);
  for (const bad of ["abc123",`${sha}XX`]) assert.throws(() => parseRerunFailedCiCliArgs(["--repo", "o/r", "--pr", "7", "--head-sha", bad]), /full 40-character/, bad);
});

test("isSmokeOnly pre-filters on smoke job names and ignores a failed verify aggregator beside a smoke failure", () => {
  const names = (...n) => n.map((name) => ({ name }));
  for (const accepted of [["viewer-smoke"], ["viewer-smoke", "deck-smoke"], ["viewer-smoke", "verify"], ["deck-smoke", "article-smoke", "verify"], ["verify"]]) assert.equal(isSmokeOnly(names(...accepted)), true, accepted.join());
  for (const rejected of [["viewer-smoke", "build (24)"], ["verify-suite", "verify"], ["viewer-smoke", "verify-suite", "verify"], []]) assert.equal(isSmokeOnly(names(...rejected)), false, rejected.join());
});

test("isSmokeTimeoutOnlyRun reads the job and step timeout signals and rejects any other failed job", async () => {
  const check = (entries) => isSmokeTimeoutOnlyRun({ repo: "owner/repo", runId: 99 }, { env: {}, runChild: makeGhMock(entries).runChild });
  assert.equal(await check([jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }, { databaseId: 12, name: "article-smoke", conclusion: "failure" }), annotations(11, JOB_TIMEOUT), annotations(12, STEP_TIMEOUT)]), true);
  assert.equal(await check([jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "failure" }, { databaseId: 13, name: "lint", conclusion: "failure" })]), false);
  assert.equal(await check([jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }), annotations(11, "The run was canceled by @someone.")]), false);
  assert.equal(await check([jobs()]), false);
  // one timed-out smoke job beside a non-timeout smoke failure is a real failure.
  assert.equal(await check([jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }, { databaseId: 12, name: "deck-smoke", conclusion: "failure" }), annotations(11, JOB_TIMEOUT), annotations(12, "Process completed with exit code 1.")]), false);
  // verify fails with a non-smoke job, or alone: never a smoke timeout.
  assert.equal(await check([jobs({ databaseId: 13, name: "verify-suite", conclusion: "failure" }, verifyFailed)]), false);
  assert.equal(await check([jobs(verifyFailed)]), false);
});

test("the timeout matcher accepts the runner-named job timeout and rejects non-timeout annotations", async () => {
  const check = (message) => isSmokeTimeoutOnlyRun({ repo: "owner/repo", runId: 99 }, { env: {}, runChild: makeGhMock([jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }), annotations(11, message)]).runChild });
  for (const message of [JOB_TIMEOUT, RUNNER_JOB_TIMEOUT, STEP_TIMEOUT, BARE_STEP_TIMEOUT]) assert.equal(await check(message), true, message);
  for (const message of ["Process completed with exit code 1.", "The operation was canceled.", ""]) assert.equal(await check(message), false, message);
});

// Multi-workflow lookup (issue 3992): the run is resolved from the head's runs, not from a hard-coded ci.yml.
const wf = (databaseId, workflowDatabaseId, workflowName, over = {}) => ({ databaseId, workflowDatabaseId, workflowName, status: "completed", conclusion: "failure", attempt: 1, headSha: opts.headSha, ...over });
const runs = (...entries) => ({ assertArgs: ["list"], stdout: JSON.stringify(entries) });
const rerun99 = { assertArgs: ["rerun", "99", "--failed"], stdout: "" };
const smokeCauses = [jobs({ databaseId: 11, name: "viewer-smoke", conclusion: "cancelled" }), annotations(11, JOB_TIMEOUT)];

test("re-runs a failed run of a workflow not named ci.yml, resolved from the head's runs", async () => {
  const { call, calls } = await run([runs(wf(99, 1, "other-ci"), wf(50, 2, "docs", { conclusion: "success" })), ...smokeCauses, rerun99]);
  assert.deepEqual(await call(), { ok: true, action: "rerun", runId: 99, attempt: 2 });
  assert.ok(!JSON.stringify(calls).includes("--workflow"), "no workflow is hard-coded");
});

test("an older failed run of a workflow whose newest run is green is not a candidate", async () => {
  const { call } = await run([runs(wf(60, 1, "ci", { conclusion: "success" }), wf(61, 1, "ci"), wf(99, 2, "other-ci")), ...smokeCauses, rerun99]);
  assert.equal((await call()).runId, 99);
});

test("two not-green newest runs refuse ambiguous_run naming each run, with a --run-id recovery that keeps --job and --reason", async () => {
  const { call, calls } = await run([runs(wf(99, 1, "ci"), wf(98, 2, "other-ci"))], NAMED);
  await assert.rejects(call(), (error) => /^ambiguous_run.*run 99 \(ci\).*run 98 \(other-ci\)/.test(error.message)
    && error.recovery === `dev-loops-run scripts/github/rerun-failed-ci.mjs --repo owner/repo --pr 7 --head-sha ${opts.headSha} --run-id <run id> --job 'test (shard 2)' --reason 'flake: no defect'`);
  assert.equal(calls.length, 1);
});

test("one non-cancelled not-green run beside a cancelled one is the candidate; two cancelled or two non-cancelled still refuse; a lone cancelled stays", async () => {
  const cancelled = (id, wfId, name) => wf(id, wfId, name, { conclusion: "cancelled" });
  const picked = await run([runs(wf(99, 1, "CI"), cancelled(98, 2, "lint")), ...smokeCauses, rerun99]);
  assert.equal((await picked.call()).runId, 99);
  const bothCancelled = await run([runs(cancelled(99, 1, "CI"), cancelled(98, 2, "lint"))]);
  await assert.rejects(bothCancelled.call(), (error) => /^ambiguous_run/.test(error.message));
  const bothFailed = await run([runs(wf(99, 1, "CI"), wf(98, 2, "other-ci"), cancelled(97, 3, "lint"))]);
  await assert.rejects(bothFailed.call(), (error) => /^ambiguous_run/.test(error.message));
  const lone = await run([runs(cancelled(99, 1, "CI"), wf(98, 2, "docs", { conclusion: "success" })), ...smokeCauses, rerun99]);
  assert.equal((await lone.call()).runId, 99);
});

test("all newest runs green resolves a green run, so run_succeeded is refused", async () => {
  const { call } = await run([runs(wf(99, 1, "ci", { conclusion: "success" }), wf(98, 2, "docs", { conclusion: "success" }))]);
  await assert.rejects(call(), (error) => /^run_succeeded/.test(error.message));
});

test("--run-id acts on the named run through the single run read", async () => {
  const { call, calls } = await run([{ assertArgs: ["view", "99"], stdout: JSON.stringify(wf(99, 1, "other-ci")) }, ...smokeCauses, rerun99], { runId: "99" });
  assert.equal((await call()).runId, 99);
  assert.ok(!JSON.stringify(calls).includes("--workflow"), "no workflow is hard-coded");
});

test("--run-id of a run at another head refuses no_run with the command without --run-id, and makes no rerun call", async () => {
  const { call, calls } = await run([{ assertArgs: ["view", "99"], stdout: JSON.stringify(wf(99, 1, "ci", { headSha: "b".repeat(40) })) }], { runId: "99" });
  await assert.rejects(call(), (error) => /^no_run/.test(error.message) && error.recovery === `dev-loops-run scripts/github/rerun-failed-ci.mjs --repo owner/repo --pr 7 --head-sha ${opts.headSha}`);
  assert.equal(calls.length, 1);
});

test("--run-id of a run that does not exist refuses no_run naming the id, with the command without --run-id, and makes no rerun call", async () => {
  const { call, calls } = await run([{ assertArgs: ["view", "404404"], exitCode: 1, stderr: "HTTP 404: Not Found" }], { runId: "404404" });
  await assert.rejects(call(), (error) => /^no_run: CI run 404404 does not exist/.test(error.message) && error.recovery === `dev-loops-run scripts/github/rerun-failed-ci.mjs --repo owner/repo --pr 7 --head-sha ${opts.headSha}`);
  assert.equal(calls.length, 1);
});

test("--run-id read that fails for another reason keeps the Failed to read error", async () => {
  const { call } = await run([{ assertArgs: ["view", "99"], exitCode: 1, stderr: "HTTP 502: Bad Gateway" }], { runId: "99" });
  await assert.rejects(call(), /Failed to read CI run 99: HTTP 502/);
});

test("an in-progress run beside a failed workflow is waited for before ambiguous_run is counted", async () => {
  const { call, calls } = await run([runs(wf(99, 1, "ci", { status: "in_progress", conclusion: null }), wf(98, 2, "other-ci")), runs(wf(99, 1, "ci"), wf(98, 2, "other-ci"))]);
  await assert.rejects(call(), (error) => /^ambiguous_run/.test(error.message));
  assert.equal(calls.length, 2);
});

test("a failed run beside a workflow that stays in progress through the wait refuses ambiguous_run with a --run-id recovery, without a rerun call", async () => {
  const stuck = runs(wf(99, 1, "ci", { status: "in_progress", conclusion: null }), wf(98, 2, "other-ci"));
  const { call, calls } = await run([stuck, stuck], NAMED);
  await assert.rejects(call(), (error) => /^ambiguous_run.*run 99 \(ci\).*run 98 \(other-ci\)/.test(error.message)
    && error.recovery === `dev-loops-run scripts/github/rerun-failed-ci.mjs --repo owner/repo --pr 7 --head-sha ${opts.headSha} --run-id <run id> --job 'test (shard 2)' --reason 'flake: no defect'`);
  assert.equal(calls.length, 2);
});

test("a single in-progress run after the wait keeps run_in_progress", async () => {
  const stuck = runs(wf(99, 1, "ci", { status: "in_progress", conclusion: null }), wf(98, 2, "other-ci", { conclusion: "success" }));
  const { call } = await run([stuck, stuck]);
  await assert.rejects(call(), (error) => /^run_in_progress/.test(error.message));
});

test("a skipped newest run counts as green, so the older failed run of that workflow is not a candidate", async () => {
  const { call } = await run([runs(wf(60, 1, "ci", { conclusion: "skipped" }), wf(61, 1, "ci"))]);
  await assert.rejects(call(), (error) => /^run_succeeded/.test(error.message));
});

test("--run-id must be a positive integer", () => {
  const base = ["--repo", "o/r", "--pr", "7", "--head-sha", opts.headSha];
  assert.equal(parseRerunFailedCiCliArgs([...base, "--run-id", "12"]).runId, "12");
  for (const bad of ["0", "-1", "abc", "1.5"]) assert.throws(() => parseRerunFailedCiCliArgs([...base, "--run-id", bad]), /--run-id must be a positive integer/, bad);
});

// --check-state-mismatch: a green run whose check run GitHub still reports in_progress.
const mismatchRun = (over = {}) => ({ assertArgs: ["view", "99"], matchByClaims: true, stdout: JSON.stringify(wf(99, 1, "ci", { conclusion: "success", ...over })) });
const mismatchRead = (runId = 99) => [
  { assertArgContains: ["check-runs"], matchByClaims: true, stdout: JSON.stringify({ check_runs: [{ name: "image", status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z", details_url: `https://github.com/owner/repo/actions/runs/${runId}/job/456` }] }) },
  { assertArgContains: ["/status"], matchByClaims: true, stdout: JSON.stringify({ statuses: [] }) },
];
const mismatchRerun = { assertArgs: ["rerun", "99"], assertArgNotContains: ["--failed"], matchByClaims: true, stdout: "" };
const MISMATCH = { runId: "99", checkStateMismatch: true };
const mismatchCommand = `dev-loops-run scripts/github/rerun-failed-ci.mjs --repo owner/repo --pr 7 --head-sha ${opts.headSha} --run-id 99 --check-state-mismatch`;
const reran = (calls) => calls.some((call) => call.args.includes("rerun"));

test("--check-state-mismatch re-runs the whole green run once a fresh read still shows its mismatch", async () => {
  const { call, calls } = await run([mismatchRun(), ...mismatchRead(), mismatchRerun], MISMATCH);
  assert.deepEqual(await call(), { ok: true, action: "rerun", runId: 99, attempt: 2, checkStateMismatches: ["image"] });
  assert.deepEqual(calls.at(-1).args, ["run", "rerun", "99", "--repo", "owner/repo"]);
});

test("--check-state-mismatch refuses a run of another head with no_run and no rerun call", async () => {
  const { call, calls } = await run([mismatchRun({ headSha: "b".repeat(40) })], MISMATCH);
  await assert.rejects(call(), (error) => /^no_run/.test(error.message) && !/drop --run-id/.test(error.message) && error.recovery === waitRecovery);
  assert.equal(reran(calls), false);
});

test("--check-state-mismatch refuses when the check-run read fails and says so", async () => {
  const badRead = { assertArgContains: ["check-runs"], matchByClaims: true, stdout: JSON.stringify({ check_runs: "bad" }) };
  const { call, calls } = await run([mismatchRun(), badRead, mismatchRead()[1]], MISMATCH);
  await assert.rejects(call(), (error) => /^no_check_state_mismatch: the check-run read .* failed/.test(error.message) && error.recovery === waitRecovery);
  assert.equal(reran(calls), false);
});

test("--check-state-mismatch refuses a run still in progress after the wait with the wait recovery and no rerun call", async () => {
  const { call, calls } = await run([mismatchRun({ status: "in_progress" }), mismatchRun({ status: "in_progress" })], MISMATCH);
  await assert.rejects(call(), (error) => /^run_in_progress/.test(error.message) && error.recovery === waitRecovery);
  assert.equal(reran(calls), false);
});

test("--check-state-mismatch refuses a red run with run_not_green and the wait recovery, so the fixer route stays open", async () => {
  const { call, calls } = await run([mismatchRun({ conclusion: "failure" })], MISMATCH);
  await assert.rejects(call(), (error) => /^run_not_green/.test(error.message) && error.recovery === waitRecovery);
  assert.equal(reran(calls), false);
});

test("--check-state-mismatch refuses when the fresh read shows no mismatch for the run, and for another run's mismatch", async () => {
  for (const reads of [[{ assertArgContains: ["check-runs"], matchByClaims: true, stdout: JSON.stringify({ check_runs: [] }) }, mismatchRead()[1]], mismatchRead(98)]) {
    const { call, calls } = await run([mismatchRun(), ...reads], MISMATCH);
    await assert.rejects(call(), (error) => /^no_check_state_mismatch/.test(error.message) && error.recovery === waitRecovery);
    assert.equal(reran(calls), false);
  }
});

test("--check-state-mismatch refuses a run at attempt 3 with the operator recovery and no rerun call", async () => {
  const { call, calls } = await run([mismatchRun({ attempt: 3 })], MISMATCH);
  await assert.rejects(call(), (error) => /^attempt_cap/.test(error.message) && error.recovery === "operator: re-run CI run 99 in the GitHub UI after checking the stuck check");
  assert.equal(reran(calls), false);
});

test("--check-state-mismatch needs --run-id and excludes --job and --reason; the recovery command round-trips through the parser", () => {
  const base = ["--repo", "o/r", "--pr", "7", "--head-sha", opts.headSha];
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--check-state-mismatch"]), /needs --run-id/);
  assert.throws(() => parseRerunFailedCiCliArgs([...base, "--run-id", "9", "--check-state-mismatch", "--job", "a", "--reason", "x"]), /excludes --job and --reason/);
  assert.equal(parseRerunFailedCiCliArgs([...base, "--run-id", "9", "--check-state-mismatch"]).checkStateMismatch, true);
  const parsed = parseRerunFailedCiCliArgs(mismatchCommand.split(" ").slice(2));
  assert.deepEqual([parsed.runId, parsed.checkStateMismatch, parsed.repo], ["99", true, "owner/repo"]);
});
