// Recorded results of each command that reads CI, one table over the same CI answer (ci-watch, AC9).
// A cell is `<exit> <result>[ w:<writes in order>]`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";

import { NO_APPROVAL_KEY_ENV, runForCode, runIdFreeEnv, trustCommentFixtures, useGhBridge } from "../_helpers.mjs";
import { runCli as probeCli } from "../../scripts/github/probe-ci-status.mts";
import { runCli as readyCli } from "../../scripts/github/ready-for-review.mts";
import { reconcileDraftGate } from "../../scripts/github/reconcile-draft-gate.mts";
import { runCli as rerunCli } from "../../scripts/github/rerun-failed-ci.mts";
import { renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { runCli as waitCli } from "../../scripts/github/wait-pr-checks.mts";

const HEAD = "a".repeat(40);
const previousCwd = process.cwd();
const root = mkdtempSync(path.join(os.tmpdir(), "ci-answers-"));

beforeAll(() => {
  writeFileSync(path.join(root, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n");
  // The comment trust config reads the default branch.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_DIR: undefined, GIT_WORK_TREE: undefined };
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, env });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  process.chdir(root);
});
afterAll(() => {
  process.chdir(previousCwd);
  rmSync(root, { recursive: true, force: true });
});

// --- one CI answer in the form each command reads ---------------------------

const PENDING = new Set(["IN_PROGRESS", "QUEUED"]);
// The buckets of `gh pr checks`.
const BUCKETS = { SUCCESS: "pass", SKIPPED: "skipping", NEUTRAL: "skipping", CANCELLED: "cancel", ERROR: "fail", FAILURE: "fail", TIMED_OUT: "fail", ACTION_REQUIRED: "fail" };

function fakeGitHub(answer, command) {
  const writes = [];
  const ok = (value) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const refused = { code: 1, stdout: "", stderr: "HTTP 500" };
  const { checks = [], statuses = [], fail = {} } = answer;
  // `fail[read]` is "refused" (the request fails) or "unreadable" (no list in the answer).
  const read = (name, value) => (fail[name] === "refused" ? refused : ok(fail[name] === "unreadable" ? "not json" : value));
  const checkRuns = checks.map(([name, state]) => (PENDING.has(state)
    ? { name, status: state.toLowerCase(), conclusion: null }
    : { name, status: "completed", conclusion: state.toLowerCase() || null }));
  const rows = [
    ...checks.map(([name, state]) => ({ name, workflow: "ci", state, bucket: BUCKETS[state] ?? "pending" })),
    ...statuses.map(([name, state]) => ({ name, workflow: "", state: state.toUpperCase(), bucket: { success: "pass", pending: "pending" }[state] ?? "fail" })),
  ];
  const runs = checkRuns.map((run, i) => ({ databaseId: 90 + i, attempt: 1, headSha: HEAD, workflowName: run.name, workflowDatabaseId: i + 1, ...run }));
  const verdict = renderGateReviewCommentBody({ gate: "draft_gate", headSha: HEAD, repo: "owner/repo", verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review" });

  const runChild = async (_command, args) => {
    const line = args.join(" ");
    if (args[0] === "pr" && args[1] === "checks") {
      // gh prints no list for a head without checks; the GraphQL read of reconcile gets an empty one.
      if (command === "ready" && rows.length === 0 && !fail.checks && !answer.emptyList) return { code: 1, stdout: "", stderr: "no checks reported" };
      return read("checks", rows);
    }
    if (line.includes("/check-runs?")) return read("checkRuns", { check_runs: checkRuns });
    if (line.includes("/check-suites?")) return read("suites", { check_suites: [] });
    if (line.includes("/status?")) return read("statuses", { statuses: statuses.map(([context, state]) => ({ context, state })) });
    if (args[0] === "run" && args[1] === "list") return read("runs", answer.runs ?? runs);
    // The run list of the replaced-run rule holds the same runs in the REST form.
    if (line.includes("/actions/runs?head_sha=")) {
      return read("runs", [{ workflow_runs: (answer.runs ?? runs).map((run) => ({ id: run.databaseId, workflow_id: run.workflowDatabaseId, run_number: 1, event: "pull_request", name: run.workflowName, status: run.status, conclusion: run.conclusion })) }]);
    }
    if (args[0] === "run" && args[1] === "view") return ok({ jobs: runs.map((run) => ({ databaseId: run.databaseId, name: run.name, conclusion: run.conclusion })) });
    if (args[0] === "run" && args[1] === "rerun") { writes.push("rerun"); return ok(""); }
    if (args[0] === "pr" && args[1] === "view" && line.endsWith("--json headRefOid")) return ok({ headRefOid: HEAD });
    if (args[0] === "pr" && args[1] === "view" && line.endsWith("statusCheckRollup")) return ok({ headRefOid: HEAD, statusCheckRollup: rows.map(({ name }) => ({ name })) });
    if (line.includes("pulls/7/reviews")) return ok("[]");
    if (line.includes("issues/7/comments")) return ok(command === "ready" ? trustCommentFixtures([[{ id: 1, body: verdict, created_at: "2026-01-01T00:00:00Z" }]]) : "[]");
    if (line === "api user") return ok({ login: "bot" });
    if (line.includes("reviewThreads") && !line.includes("mutation")) return ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
    if (line.includes("isDraft") && line.includes("headRefOid")) {
      // ready reads a draft; reconcile reads a PR that already left draft.
      return ok({ data: { repository: { pullRequest: { id: "PR_1", number: 7, isDraft: command === "ready", headRefOid: HEAD, baseRefOid: "b".repeat(40), baseRefName: "main", state: "OPEN", title: "t", body: "" } } } });
    }
    // The draft conversion of reconcile reads the node id first.
    if (line.includes("pullRequest(number: $number)")) return ok({ data: { repository: { pullRequest: { id: "PR_1", isDraft: false } } } });
    if (line.includes("convertPullRequestToDraft")) { writes.push("draft"); return refused; }
    if (args[0] === "pr" && args[1] === "ready") {
      writes.push(args.includes("--undo") ? "draft" : "ready");
      // The first write of reconcile ends the run: what follows it is no CI answer.
      return command === "ready" ? ok("") : refused;
    }
    writes.push(`unexpected: ${line}`);
    return refused;
  };
  return { runChild: useGhBridge(runChild), writes };
}

// --- the commands -----------------------------------------------------------

async function cli(entry, argv, runtime) {
  let stdout = "";
  let stderr = "";
  const code = await runForCode(entry, argv, {
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
    env: runIdFreeEnv({ ...NO_APPROVAL_KEY_ENV }),
    ...runtime,
  });
  return { code, payload: JSON.parse(stdout || stderr.trim().split("\n").at(-1)) };
}

const ERRORS = [
  ["ci-blocked", /has blocking CI checks$/],
  ["ci-not-green", /CI is not green$/],
  ["ci-blocked", /CI is not green\. Blocking CI\/check state/],
  ["ci-none", /CI is not green\. No CI\/check runs were reported/],
  ["ci-read", /Could not read the checks of PR #7|Failed to check PR #7 CI status/],
  ["draft-write", /draft/i],
  ["no-run", /^no_run:/],
  ["green-run", /^run_succeeded:/],
  ["not-smoke", /^not_smoke_timeout:/],
  ["ambiguous", /^ambiguous_run:/],
  ["running", /^run_in_progress:/],
  ["read", /HTTP 500|JSON|Unexpected|gh command failed|not a list|Failed to read|answer/i],
];
const named = (message) => ERRORS.find(([, pattern]) => pattern.test(message))?.[0] ?? message;
const watched = ({ code, payload }) => `${code} ${payload.error ? named(payload.error) : `${payload.status}/${payload.ciStatus}`}`;
const acted = ({ code, payload }) => `${code} ${payload.error ? named(payload.error) : payload.action}`;
const flags = ["--repo", "owner/repo", "--pr", "7"];
const watch = (runChild) => ({ runChild, delayImpl: async () => {}, now: () => 1_000, headsNeverCheckless: false });

const COMMANDS = {
  probe: async (runChild) => watched(await cli(probeCli, [...flags, "--timeout", "0"], watch(runChild))),
  commit: async (runChild) => watched(await cli(probeCli, ["--repo", "owner/repo", "--commit", HEAD, "--timeout", "0"], watch(runChild))),
  wait: async (runChild) => watched(await cli(waitCli, [...flags, "--timeout", "0"], watch(runChild))),
  ready: async (runChild) => acted(await cli(readyCli, flags, {
    runChild,
    repoRoot: root,
    evaluatePrSizeBudget: () => ({ ok: true, outcome: "pass", reasons: [] }),
    evaluateAdrTripwire: () => ({ ok: true, outcome: "pass", triggers: [], reasons: [] }),
    evaluateCommentDiscipline: () => ({ ok: true, outcome: "pass", reasons: [] }),
    coordinationSnapshotRoot: path.join(root, "snapshots"),
  })),
  reconcile: async (runChild) => {
    try {
      const result = await reconcileDraftGate({ repo: "owner/repo", pr: 7 }, { env: runIdFreeEnv({ ...NO_APPROVAL_KEY_ENV }), repoRoot: root, runChild });
      return `0 ${result.action}`;
    } catch (error) {
      return `1 ${named(error.message)}`;
    }
  },
  rerun: async (runChild) => acted(await cli(rerunCli, [...flags, "--head-sha", HEAD], { runChild, sleep: async () => {}, now: () => 0, waitBudgetMs: 0 })),
};

async function cell(command, answer) {
  const { runChild, writes } = fakeGitHub(answer, command);
  const result = await COMMANDS[command](runChild);
  return writes.length > 0 ? `${result} w:${writes.join(",")}` : result;
}

// --- the table --------------------------------------------------------------

const one = (state) => ({ checks: [["ci", state]] });
const status = (state) => ({ statuses: [["circle", state]] });
const all = (kind) => ({ fail: { checkRuns: kind, statuses: kind, checks: kind, runs: kind } });
const PASSED = { databaseId: 1, status: "completed", conclusion: "success", attempt: 1, headSha: HEAD, workflowName: "ci", workflowDatabaseId: 1, name: "ci" };

// [name, CI answer, [probe, probe --commit, wait, ready, reconcile, rerun]]
const ROWS = [
  ["success", one("SUCCESS"),
    ["0 success/success", "0 success/success", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
  ["failure", one("FAILURE"),
    ["0 failure/failure", "0 failure/failure", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["timed out", one("TIMED_OUT"),
    ["0 failure/failure", "0 failure/failure", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["action required", one("ACTION_REQUIRED"),
    ["0 failure/failure", "0 failure/failure", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["startup failure", one("STARTUP_FAILURE"),
    ["0 failure/failure", "0 failure/failure", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["cancelled", one("CANCELLED"),
    ["0 pending/none", "0 failure/failure", "2 pending/none", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["stale", one("STALE"),
    ["0 pending/none", "0 failure/failure", "2 pending/none", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["neutral", one("NEUTRAL"),
    ["0 success/success", "0 success/success", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
  ["skipped", one("SKIPPED"),
    ["0 success/success", "0 success/success", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
  ["in progress", one("IN_PROGRESS"),
    ["0 pending/pending", "0 pending/pending", "2 pending/pending", "1 ci-blocked", "1 ci-blocked", "1 running"]],
  ["queued", one("QUEUED"),
    ["0 pending/pending", "0 pending/pending", "2 pending/pending", "1 ci-blocked", "1 ci-blocked", "1 running"]],
  ["success and cancelled", { checks: [["ci", "SUCCESS"], ["lint", "CANCELLED"]] },
    ["0 pending/none", "0 failure/failure", "2 pending/none", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["success and stale", { checks: [["ci", "SUCCESS"], ["lint", "STALE"]] },
    ["0 pending/none", "0 failure/failure", "2 pending/none", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["success and pending", { checks: [["ci", "SUCCESS"], ["lint", "IN_PROGRESS"]] },
    ["0 pending/pending", "0 pending/pending", "2 pending/pending", "1 ci-blocked", "1 ci-blocked", "1 running"]],
  ["failure and pending", { checks: [["ci", "FAILURE"], ["lint", "IN_PROGRESS"]] },
    ["0 failure/failure", "0 failure/failure", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 ambiguous"]],
  ["status success", status("success"),
    ["0 success/success", "0 pending/pending", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 no-run"]],
  ["status failure", status("failure"),
    ["0 failure/failure", "0 pending/pending", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 no-run"]],
  ["status error", status("error"),
    ["0 failure/failure", "0 pending/pending", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 no-run"]],
  ["status pending", status("pending"),
    ["0 pending/pending", "0 pending/pending", "2 pending/pending", "1 ci-blocked", "1 ci-blocked", "1 no-run"]],
  // The run list names workflows, not these jobs: it holds the ci run and the Gate evidence run that owns them.
  // `probe --commit` and `rerun` leave that run out by its workflow name.
  ["gate-evidence failed, ci passed", { checks: [["ci", "SUCCESS"], ["gate-evidence-runner", "CANCELLED"], ["head-declared-keys", "FAILURE"]], statuses: [["gate-evidence", "failure"]], runs: [PASSED, { ...PASSED, databaseId: 2, conclusion: "cancelled", workflowName: "Gate evidence", workflowDatabaseId: 2, name: "Gate evidence" }] },
    ["0 success/success", "0 success/success", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
  ["gate-evidence run failed, ci passed", { checks: [["ci", "SUCCESS"], ["gate-evidence-runner", "FAILURE"]], statuses: [["gate-evidence", "failure"]], runs: [PASSED, { ...PASSED, databaseId: 2, conclusion: "failure", workflowName: "Gate evidence", workflowDatabaseId: 2, name: "Gate evidence" }] },
    ["0 success/success", "0 success/success", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
  ["gate-evidence failed, ci failed", { checks: [["ci", "FAILURE"]], statuses: [["gate-evidence", "failure"]] },
    ["0 failure/failure", "0 failure/failure", "1 failure/failure", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["only gate-evidence, failed", { statuses: [["gate-evidence", "failure"]] },
    ["0 success/none", "0 pending/pending", "0 success/none", "1 ci-not-green", "1 ci-none", "1 no-run"]],
  ["head without checks", {},
    ["0 success/none", "0 pending/pending", "0 success/none", "1 ci-not-green", "1 ci-none", "1 no-run"]],
  ["head without checks, gh prints an empty list", { emptyList: true },
    ["0 success/none", "0 pending/pending", "0 success/none", "1 ci-not-green", "1 ci-none", "1 no-run"]],
  ["every read refused", all("refused"),
    ["0 pending/pending", "1 read", "2 pending/pending", "1 ci-read", "1 ci-read", "1 read"]],
  ["every read unreadable", all("unreadable"),
    ["0 pending/pending", "1 read", "2 pending/pending", "1 ci-read", "1 ci-read", "1 read"]],
  ["statuses refused beside a passed check", { ...one("SUCCESS"), fail: { statuses: "refused" } },
    ["0 pending/pending", "0 success/success", "2 pending/pending", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
  ["check suites refused, head without checks", { fail: { suites: "refused" } },
    ["0 pending/pending", "0 pending/pending", "2 pending/pending", "1 ci-not-green", "1 ci-none", "1 no-run"]],
  ["completed check without a conclusion", one(""),
    ["0 pending/none", "0 pending/pending", "2 pending/none", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["completed check with an unknown conclusion", one("NEW_VALUE"),
    ["0 pending/none", "0 pending/pending", "2 pending/none", "1 ci-blocked", "1 ci-blocked", "1 not-smoke"]],
  ["cut run list: 100 passed runs", { checks: [["ci", "SUCCESS"]], runs: Array.from({ length: 100 }, (_, i) => ({ ...PASSED, databaseId: i + 1 })) },
    ["0 success/success", "0 pending/pending", "0 success/success", "0 marked_ready w:ready", "1 draft-write w:draft", "1 green-run"]],
];

for (const [name, answer, expected] of ROWS) {
  test(`recorded: ${name}`, async () => {
    const cells = [];
    for (const command of Object.keys(COMMANDS)) cells.push(await cell(command, answer));
    assert.deepEqual(cells, expected);
    // The GraphQL client repeats an unreadable answer with real backoff (about 14 s).
  }, 30_000);
}
