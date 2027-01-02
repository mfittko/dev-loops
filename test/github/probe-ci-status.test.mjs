import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runNode as runNodeHelper, useGhBridge } from "../_helpers.mjs";
import { runGhStub } from "../_github-fake-preload.mjs";

import { parseCiWatchCliArgs, runCli, watchCiStatus, watchCommitCiStatus } from "../../scripts/github/probe-ci-status.mts";
import { REPLACED_CHECK_RUNS, REPLACED_RUNS, workflowRun } from "./_replaced-run-fixture.mjs";

const scriptPath = path.resolve("scripts/github/probe-ci-status.mts");
const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);
const RUN_CHILD = Symbol("probe-ci-status-run-child");

function prView(headSha, checkNames = []) {
  return JSON.stringify({
    headRefOid: headSha,
    statusCheckRollup: checkNames.map((name) => ({ name })),
  });
}
function checkRuns(runs) {
  return JSON.stringify({ check_runs: runs });
}
function statuses(items) {
  return JSON.stringify({ statuses: items });
}

// Router-style gh stub: matches each call's args against a rule and returns its
// stdout. Repeatable (steady-state polling) by default; `routesBySha` lets a
// later poll observe an advanced head SHA. Avoids real sleeping/network.
async function withGhStub({ routes = [], shaSequence = null }, fn) {
  let prViewCount = 0;
  const runChild = async (_command, args) => {
    const argv = args.join(" ");
    const matches = (needles) => needles.every((needle) => argv.includes(needle));
    if (shaSequence && matches(["pr", "view"])) {
      const sha = shaSequence[Math.min(prViewCount, shaSequence.length - 1)];
      prViewCount += 1;
      return { code: 0, stdout: JSON.stringify({ headRefOid: sha, statusCheckRollup: [{ name: "build" }] }), stderr: "" };
    }
    const route = routes.find((candidate) => matches(candidate.match));
    if (route) {
      const stdout = typeof route.stdout === "function" ? route.stdout({ args, argv }) : route.stdout;
      return { code: route.exitCode ?? 0, stdout, stderr: route.stderr ?? "" };
    }
    // A head without workflow runs, unless a route above says otherwise.
    if (argv.includes("/actions/runs?head_sha=")) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: "" };
    return { code: 97, stdout: "", stderr: `unexpected gh args: ${argv}\n` };
  };
  return fn({ ...process.env, [RUN_CHILD]: useGhBridge(runChild) });
}

for (const [label, runs, checks, status] of [
  ["a cancelled run that a later green run replaced reads green", REPLACED_RUNS, REPLACED_CHECK_RUNS, "success"],
  ["a green old run beside an unfinished run without checks reads pending", [workflowRun({ conclusion: "success" }), workflowRun({ id: 2, run_number: 2, status: "in_progress", conclusion: null })], [{ status: "completed", conclusion: "success", name: "verify" }], "pending"],
]) {
  test(`watch-ci: ${label}`, async () => {
    await withGhStub({ routes: [
      { match: ["pr", "view"], stdout: prView("sha-a", ["verify"]) },
      { match: ["/actions/runs?head_sha=sha-a"], stdout: JSON.stringify({ workflow_runs: runs }) },
      { match: ["check-runs"], stdout: checkRuns(checks) },
      { match: ["/status"], stdout: statuses([]) },
    ] }, async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0 }, fastDeps(env));
      assert.equal(result.ciStatus, status);
    });
  });
}

// check-runs route that reports in_progress on the first poll and success
// afterwards, so a pending->success transition is testable without a child CLI.
async function withGhStubFlip(fn) {
  let checkRunsCount = 0;
  return withGhStub({
    routes: [
      { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
      {
        match: ["check-runs"],
        stdout: () => checkRuns([checkRunsCount++ === 0
          ? { status: "in_progress", conclusion: null, name: "build" }
          : { status: "completed", conclusion: "success", name: "build" }]),
      },
      { match: ["/status"], stdout: statuses([]) },
    ],
  }, fn);
}

// No real sleeping: inject a no-op delay + frozen clock.
// headsNeverCheckless is pinned off so the repo's own `.devloops` opt-in does not leak into these tests.
const fastDeps = (env, extra = {}) => ({ env, ghCommand: "gh", runChild: env[RUN_CHILD], delayImpl: async () => {}, now: () => 1_000, headsNeverCheckless: false, ...extra });

test("watch-ci returns terminal success when all checks pass", async () => {
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "success");
      assert.equal(result.headSha, "sha-a");
      assert.deepEqual(result.failedChecks, []);
    },
  );
});

test("watch-ci returns terminal failure with failedChecks populated", async () => {
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["lint"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "failure", name: "lint" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "failure");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "failure");
      assert.deepEqual(result.failedChecks, [{ name: "lint" }]);
    },
  );
});

test("watch-ci transitions pending -> success across polls", async () => {
  await withGhStubFlip(async (env) => {
    const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
    assert.equal(result.status, "success");
    assert.equal(result.attempts, 2);
  });
});

test("watch-ci swallows a throwing onHeartbeat lease refresh instead of aborting the watch", async () => {
  // pollIntervalMs above WATCH_HEARTBEAT_MS (45s) forces a heartbeat (and its
  // onHeartbeat lease refresh) to fire mid-poll. A throwing ensureOwnershipImpl
  // must not stop the watch from reaching its second, terminal poll.
  await withGhStubFlip(async (env) => {
    const result = await watchCiStatus(
      { repo: "owner/repo", pr: 7, pollIntervalMs: 100_000, timeoutMs: 200_000 },
      { ...fastDeps(env), ensureOwnershipImpl: async () => { throw new Error("boom"); } },
    );
    assert.equal(result.status, "success");
    assert.equal(result.attempts, 2);
  });
});

test("watch-ci returns timeout when CI stays pending past the budget", async () => {
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 25 }, fastDeps(env));
      assert.equal(result.status, "timeout");
      assert.equal(result.settled, false);
      assert.equal(result.ciStatus, "pending");
    },
  );
});

test("watch-ci reports its last poll on timeout without a further head and checks read", async () => {
  let headReads = 0;
  let checkRunReads = 0;
  let statusReads = 0;
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: () => { headReads += 1; return prView("sha-a", ["build"]); } },
        { match: ["check-runs"], stdout: () => { checkRunReads += 1; return checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]); } },
        { match: ["/status"], stdout: () => { statusReads += 1; return statuses([]); } },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 25 }, fastDeps(env));
      assert.equal(result.status, "timeout");
      assert.equal(result.headSha, "sha-a");
      // One baseline read plus one read per poll: none after the last poll.
      assert.equal(headReads, result.attempts + 1);
      // Each poll reads checks and status once; none follows the last poll.
      assert.equal(checkRunReads, result.attempts);
      assert.equal(statusReads, result.attempts);
    },
  );
});

test("watch-ci returns changed when the head SHA advances mid-wait", async () => {
  // Poll 1 sees sha-a (pending); poll 2 sees the advanced sha-b -> changed.
  await withGhStub(
    {
      shaSequence: ["sha-a", "sha-a", "sha-b"],
      routes: [
        { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      // timeoutMs 10 leaves two polls, so the head advances on the last one.
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 10 }, fastDeps(env));
      assert.equal(result.status, "changed");
      assert.equal(result.settled, false);
      assert.equal(result.headSha, "sha-b");
    },
  );
});

test("watch-ci settles no-checks success only after the grace window", async () => {
  // Genuinely check-less repo (empty rollup, zero check-runs/statuses): does NOT
  // settle on the first poll, settles after NO_CHECKS_GRACE_POLLS (2).
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        { match: ["check-runs"], stdout: checkRuns([]) },
        { match: ["/status"], stdout: statuses([]) },
        { match: ["check-suites"], stdout: JSON.stringify({ check_suites: [] }) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "none");
      assert.equal(result.attempts, 2); // grace: not the first poll
    },
  );
});

// An unfinished workflow run has a check suite but no check run yet: never green.
const suites = (...items) => JSON.stringify({ check_suites: items });
const suite = (status, slug = "github-actions") => ({ status, app: { slug } });
const checklessRoutes = (suitesRoute) => [
  { match: ["pr", "view"], stdout: prView("sha-a", []) },
  { match: ["check-runs"], stdout: checkRuns([]) },
  { match: ["/status"], stdout: statuses([]) },
  { match: ["commits/sha-a/check-suites"], ...suitesRoute },
];
const watch = (env, timeoutMs, extra = {}) =>
  watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs }, fastDeps(env, extra));
const outcome = ({ status, settled, ciStatus }) => ({ status, settled, ciStatus });
const PENDING_SINGLE = { status: "pending", settled: false, ciStatus: "pending" };
const PENDING_WATCH = { status: "timeout", settled: false, ciStatus: "pending" };

for (const [label, stdout] of [
  ["alone", suites(suite("pending"))],
  ["beside a completed one", suites(suite("completed"), suite("in_progress"))],
  // The real --paginate --slurp shape: one object per page.
  ["on a second page", JSON.stringify([{ check_suites: [suite("completed")] }, { check_suites: [suite("in_progress")] }])],
]) {
  test(`watch-ci never settles a check-less head with an unfinished Actions suite ${label}`, async () => {
    await withGhStub({ routes: checklessRoutes({ stdout }) }, async (env) => {
      assert.deepEqual(outcome(await watch(env, 0)), PENDING_SINGLE);
      assert.deepEqual(outcome(await watch(env, 100)), PENDING_WATCH);
    });
  });
}

test("watch-ci reports the real result of jobs that register after the grace", async () => {
  let reads = 0;
  const routes = checklessRoutes({ stdout: suites(suite("queued")) });
  routes[1] = {
    match: ["check-runs"],
    stdout: () => {
      const i = reads++;
      if (i < 3) return checkRuns([]);
      return checkRuns([i === 3
        ? { status: "in_progress", conclusion: null, name: "ci" }
        : { status: "completed", conclusion: "failure", name: "ci" }]);
    },
  };
  await withGhStub({ routes }, async (env) => {
    const result = await watch(env, 1000);
    assert.deepEqual(outcome(result), { status: "failure", settled: true, ciStatus: "failure" });
    assert.equal(result.attempts, 5);
  });
});

for (const [label, listed] of [
  ["no suite", []],
  ["only completed Actions suites", [suite("completed")]],
  ["a queued suite of another app", [suite("queued", "other-app")]],
]) {
  test(`watch-ci settles a check-less head with ${label}`, async () => {
    await withGhStub({ routes: checklessRoutes({ stdout: suites(...listed) }) }, async (env) => {
      const single = await watch(env, 0);
      assert.deepEqual(outcome(single), { status: "success", settled: true, ciStatus: "none" });
      assert.equal(single.attempts, 1);
      const watched = await watch(env, 100);
      assert.deepEqual(outcome(watched), { status: "success", settled: true, ciStatus: "none" });
      assert.equal(watched.attempts, 2);
    });
  });
}

for (const [label, failed] of [
  ["an HTTP 502", { stdout: "", stderr: "HTTP 502", exitCode: 1 }],
  ["an unparseable answer", { stdout: "<html>" }],
  ["an answer without check_suites", { stdout: "{}" }],
  ["an empty page list", { stdout: "[]" }],
]) {
  test(`watch-ci keeps a check-less head pending on ${label} from check-suites`, async () => {
    await withGhStub({ routes: checklessRoutes(failed) }, async (env) => {
      assert.deepEqual(outcome(await watch(env, 0)), PENDING_SINGLE);
      assert.deepEqual(outcome(await watch(env, 100)), PENDING_WATCH);
    });
  });
}

test("watch-ci reports a run that finishes between the check-runs read and the check-suites read", async () => {
  let reads = 0;
  const routes = checklessRoutes({ stdout: suites(suite("completed")) });
  routes[1] = {
    match: ["check-runs"],
    stdout: () => checkRuns(reads++ === 0 ? [] : [{ status: "completed", conclusion: "failure", name: "lint" }]),
  };
  await withGhStub({ routes }, async (env) => {
    const result = await watch(env, 0);
    assert.deepEqual(outcome(result), { status: "failure", settled: true, ciStatus: "failure" });
    assert.equal(result.attempts, 1);
  });
});

test("watch-ci settles on the next successful check-suites read after a failed one", async () => {
  let reads = 0;
  const routes = checklessRoutes({ stdout: () => (reads++ === 0 ? "<html>" : suites()) });
  await withGhStub({ routes }, async (env) => {
    const result = await watch(env, 100);
    assert.deepEqual(outcome(result), { status: "success", settled: true, ciStatus: "none" });
    assert.equal(result.attempts, 3);
  });
});

for (const [label, runs, commitStatuses, settled] of [
  ["green", [{ status: "completed", conclusion: "success", name: "build" }], [], true],
  ["failed", [{ status: "completed", conclusion: "failure", name: "build" }], [], true],
  ["running", [{ status: "in_progress", conclusion: null, name: "build" }], [], false],
  ["status-only", [], [{ state: "success", context: "external" }], true],
]) {
  test(`watch-ci reads no check suites for a ${label} head`, async () => {
    const calls = [];
    const routes = checklessRoutes({});
    routes[1] = { match: ["check-runs"], stdout: ({ argv }) => { calls.push(argv); return checkRuns(runs); } };
    routes[2] = { match: ["/status"], stdout: statuses(commitStatuses) };
    routes[3] = { match: ["check-suites"], stdout: ({ argv }) => { calls.push(argv); return suites(); } };
    await withGhStub({ routes }, async (env) => {
      const result = await watch(env, 0);
      assert.equal(result.settled, settled);
      assert.equal(result.attempts, 1);
      assert.equal(calls.length, 1);
    });
  });
}

test("watch-ci holds a gate-evidence-only head until its Actions suite completes", async () => {
  let reads = 0;
  const routes = checklessRoutes({ stdout: () => suites(suite(reads++ < 2 ? "in_progress" : "completed")) });
  routes[1] = { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "gate-evidence-runner" }]) };
  await withGhStub({ routes }, async (env) => {
    const result = await watch(env, 100);
    assert.deepEqual(outcome(result), { status: "success", settled: true, ciStatus: "none" });
    assert.equal(result.attempts, 4);
  });
});

test("watch-ci with headsNeverCheckless never settles a check-less head as success", async () => {
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        { match: ["check-runs"], stdout: checkRuns([]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const deps = fastDeps(env, { headsNeverCheckless: true });
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, deps);
      assert.equal(result.status, "timeout");
      assert.equal(result.settled, false);
      const single = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0 }, deps);
      assert.equal(single.settled, false);
    },
  );
});

test("watch-ci loads headsNeverCheckless from the checkout .devloops when the dep is omitted", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "probe-ci-devloops-"));
  const cwd = process.cwd();
  try {
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nci:\n  headsNeverCheckless: true\n");
    await withGhStub(
      {
        routes: [
          { match: ["pr", "view"], stdout: prView("sha-a", []) },
          { match: ["check-runs"], stdout: checkRuns([]) },
          { match: ["/status"], stdout: statuses([]) },
        ],
      },
      async (env) => {
        process.chdir(repoRoot);
        const { headsNeverCheckless: _omitted, ...deps } = fastDeps(env);
        const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, deps);
        assert.equal(result.status, "timeout");
        assert.equal(result.settled, false);
      },
    );
  } finally {
    process.chdir(cwd);
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("watch-ci with headsNeverCheckless awaits a mandatory workflow that registers after the grace", async () => {
  let checkRunsCount = 0;
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        {
          match: ["check-runs"],
          stdout: () => {
            const i = checkRunsCount++;
            if (i < 3) return checkRuns([]);
            return checkRuns([i === 3
              ? { status: "in_progress", conclusion: null, name: "ci" }
              : { status: "completed", conclusion: "failure", name: "ci" }]);
          },
        },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 1000 },
        fastDeps(env, { headsNeverCheckless: true }),
      );
      assert.equal(result.status, "failure");
      assert.equal(result.settled, true);
    },
  );
});

test("watch-ci single check (timeout-ms 0) settles no-checks success immediately", async () => {
  // No waiting budget → no grace window → a clean no-checks head reports at once.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        { match: ["check-runs"], stdout: checkRuns([]) },
        { match: ["/status"], stdout: statuses([]) },
        { match: ["check-suites"], stdout: JSON.stringify({ check_suites: [] }) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.ciStatus, "none");
      assert.equal(result.attempts, 1);
    },
  );
});

test("watch-ci does NOT settle no-checks early when a check appears after zero-check polls", async () => {
  // Poll 1: zero check-runs (provider hasn't registered yet). Poll 2: a terminal
  // check appears. Must classify the check, NOT fabricate success on the race.
  let checkRunsCount = 0;
  await withGhStub(
    {
      routes: [
        // Rollup lists no expected check on poll 1 (provider hasn't registered),
        // so the head looks check-less until the run appears.
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        {
          match: ["check-runs"],
          stdout: () => checkRuns(checkRunsCount++ === 0 ? [] : [{ status: "completed", conclusion: "success", name: "build" }]),
        },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.ciStatus, "success"); // classified the real check, not none
      assert.equal(result.attempts, 2);
      assert.deepEqual(result.failedChecks, []);
    },
  );
});

test("watch-ci treats expected-but-unreported checks (rollup) as pending, not none", async () => {
  // statusCheckRollup lists an expected "build" check, but the check-runs/status
  // APIs report zero terminal -> pending the whole budget, then timeout. Never none/success.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 25 }, fastDeps(env));
      // Expected-but-unreported checks suppress the no-checks settle: the watcher
      // waits out the budget (timeout) instead of fabricating a success.
      assert.equal(result.status, "timeout");
      assert.equal(result.settled, false);
    },
  );
});

test("watch-ci never fabricates success from a gh-api error on check-runs", async () => {
  // check-runs API errors (non-zero exit) with zero statuses: must NOT be read
  // as empty -> keep polling -> timeout, never success.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        { match: ["check-runs"], stdout: "boom\n", exitCode: 1 },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 30 }, fastDeps(env));
      assert.equal(result.status, "timeout");
      assert.equal(result.ciStatus, "pending");
    },
  );
});

test("watch-ci single check (timeout-ms 0) reports live pending without waiting", async () => {
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0 }, fastDeps(env));
      assert.equal(result.status, "pending");
      assert.equal(result.attempts, 1);
    },
  );
});

test("watch-ci uses per-poll rollup names: empty then populated for the SAME sha stays pending", async () => {
  // Poll 1: statusCheckRollup is empty (provider hasn't registered the check) and
  // check-runs are empty -> looks check-less. Poll 2+: the SAME sha now lists an
  // expected "build" check in the rollup, but check-runs still report zero.
  // With the (buggy) baseline rollup names this would settle none->success at the
  // grace floor; with per-poll currentNames the expected check suppresses the
  // no-checks settle, so it waits out the budget -> timeout. Never success.
  let prViewCount = 0;
  await withGhStub(
    {
      routes: [
        {
          match: ["pr", "view"],
          stdout: () => prView("sha-a", prViewCount++ === 0 ? [] : ["build"]),
        },
        { match: ["check-runs"], stdout: checkRuns([]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 30 }, fastDeps(env));
    // The expected-but-unreported check (from the per-poll populated rollup)
    // suppresses the no-checks settle: with stale baseline names this would have
    // settled success at the grace floor instead of waiting out the budget.
      assert.equal(result.status, "timeout");
      assert.equal(result.settled, false);
      assert.notEqual(result.status, "success");
    },
  );
});

test("watch-ci surfaces a commit-status failure with NO check-runs (CircleCI)", async () => {
  // CircleCI-style: failure reported via the commit-STATUS API as a context,
  // with zero check-runs. ciStatus must be "failure" AND failedChecks must
  // include the failing context (name + state), not be empty.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", []) },
        { match: ["check-runs"], stdout: checkRuns([]) },
        { match: ["/status"], stdout: statuses([{ state: "failure", context: "ci/circleci: build" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "failure");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "failure");
      assert.deepEqual(result.failedChecks, [{ name: "ci/circleci: build", conclusion: "failure" }]);
    },
  );
});

test("watch-ci polls at t=0: an already-green head settles in one attempt with zero delay", async () => {
  // The first poll must run before any delay, so a head whose CI is already
  // terminal settles immediately (attempts=1) without waiting a poll interval.
  let delayCalls = 0;
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 },
        {
          env,
          ghCommand: "gh",
          runChild: env[RUN_CHILD],
          delayImpl: async () => { delayCalls += 1; },
          now: () => 1_000,
        },
      );
      assert.equal(result.status, "success");
      assert.equal(result.attempts, 1);
      // Settled on the immediate t=0 poll: no sleep ever ran before the fetch.
      assert.equal(delayCalls, 0);
    },
  );
});

test("watch-ci parses defaults and flags", () => {
  const defaults = parseCiWatchCliArgs(["--repo", "owner/repo", "--pr", "7"]);
  assert.equal(defaults.pollIntervalMs, 60_000);
  assert.equal(defaults.timeoutMs, 1_800_000);
  assert.equal(defaults.repo, "owner/repo");
  assert.equal(defaults.pr, 7);

  const custom = parseCiWatchCliArgs(["--repo", " owner/repo ", "--pr", "7", "--timeout", "0", "--poll-interval-ms", "5000"]);
  assert.equal(custom.repo, "owner/repo");
  assert.equal(custom.timeoutMs, 0);
  assert.equal(custom.pollIntervalMs, 5000);
});

test("watch-ci rejects malformed arguments deterministically", async () => {
  const missingPr = await runNode(["--repo", "owner/repo"]);
  assert.equal(missingPr.code, 1);
  assert.match(JSON.parse(missingPr.stderr).error, /requires --repo.*and either --pr.*or --commit/i);

  const badTimeout = await runNode(["--repo", "owner/repo", "--pr", "7", "--timeout", "-1"]);
  assert.equal(badTimeout.code, 1);
  assert.match(JSON.parse(badTimeout.stderr).error, /--timeout must be a non-negative number of seconds/);

  const badInterval = await runNode(["--repo", "owner/repo", "--pr", "7", "--poll-interval-ms", "0"]);
  assert.equal(badInterval.code, 1);
  assert.match(JSON.parse(badInterval.stderr).error, /--poll-interval-ms must be a positive integer/);
});

test("watch-ci --help prints usage and exits 0", async () => {
  const helpLong = await runNode(["--help"]);
  assert.equal(helpLong.code, 0);
  assert.equal(helpLong.stderr, "");
  assert(helpLong.stdout.includes("probe-ci-status.mjs"));
  assert(helpLong.stdout.includes("--repo"));
  assert(helpLong.stdout.includes("--timeout <seconds>"));
  assert.match(helpLong.stdout, /unfinished GitHub Actions workflow run keeps a check-less head\s+pending/);
  assert.match(helpLong.stdout, /ci\.headsNeverCheckless covers a head whose run never registers/);
  assert.match(helpLong.stdout, /cancel\s+it,\s+then\s+re-run\s+it\.\s+A\s+cancel\s+alone\s+leaves\s+the\s+head\s+check-less,\s+and\s+it\s+then\s+settles\s+success/);

  const helpShort = await runNode(["-h"]);
  assert.equal(helpShort.code, 0);
  assert.equal(helpShort.stdout, helpLong.stdout);
});

// ---------------------------------------------------------------------------
// Loop-derived gate-evidence exclusion (#1531): watch-ci / probe-ci-status must
// apply the same LOOP_DERIVED_CI_CHECK_NAMES exclusion as
// detect-copilot-loop-state.mjs, so the wait never block-waits on the
// gate-evidence status/check-run the loop itself derives. Mirrors
// deriveLoopCiStatusFromRollup.
// ---------------------------------------------------------------------------
import { deriveLoopCiStatusFromRollup } from "@dev-loops/core/loop/copilot-ci-status";

test("watch-ci settles success when gate-evidence is the only pending entry (self-referential trigger, #1531)", async () => {
  // Trigger 1: the verdict needs green CI, and gate-evidence cannot go green
  // until the verdict exists. gate-evidence-runner is still in_progress; the
  // gate-evidence status is pending. Every REAL check is green. The wait must
  // settle success, not burn the budget.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "changes", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "success", name: "verify" },
          { status: "completed", conclusion: "success", name: "changes" },
          { status: "in_progress", conclusion: null, name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "success");
      assert.deepEqual(result.failedChecks, []);
    },
  );
});

test("watch-ci settles success when gate-evidence pending on unresolved threads (trigger 2, #1584 reproduction)", async () => {
  // Trigger 2: ALL check-runs complete and green (including gate-evidence-runner),
  // gate-evidence status pending due to unresolved gate-authored threads. The
  // wait settles on real CI; thread enforcement is owned by the pre-merge
  // evidence check (#1585), not the CI wait.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "changes", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "success", name: "verify" },
          { status: "completed", conclusion: "success", name: "changes" },
          { status: "completed", conclusion: "success", name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "success");
      assert.deepEqual(result.failedChecks, []);
    },
  );
});

test("watch-ci blocks when gate-evidence is pending AND a real check fails (exclusion does not mask failure, #1531)", async () => {
  // gate-evidence pending + a genuinely failing real check → the wait must
  // still block (failure), and the real failure must be reported in failedChecks.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "changes", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "failure", name: "verify" },
          { status: "completed", conclusion: "success", name: "changes" },
          { status: "completed", conclusion: "success", name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "failure");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "failure");
      assert.deepEqual(result.failedChecks, [{ name: "verify" }]);
    },
  );
});

test("watch-ci: gate-evidence red alone does not mask a green run — surfaces excludedFailureDetails (#1531)", async () => {
  // gate-evidence status FAILURE + every real check green → ciStatus success
  // (the exclusion resolves it), but excludedFailureDetails lists gate-evidence
  // so a reader can tell "green apart from gate-evidence" from "green".
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "changes", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "success", name: "verify" },
          { status: "completed", conclusion: "success", name: "changes" },
          { status: "completed", conclusion: "success", name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "failure", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "success");
      assert.deepEqual(result.failedChecks, []);
      assert.deepEqual(result.excludedFailureDetails, ["gate-evidence"]);
    },
  );
});

test("watch-ci: a green run with no gate-evidence entry reports empty excludedFailureDetails", async () => {
  // Plain green (no gate-evidence present) — excludedFailureDetails is empty,
  // distinct from "green apart from gate-evidence".
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "success", name: "verify" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.deepEqual(result.excludedFailureDetails, []);
    },
  );
});

test("watch-ci: a failing gate-evidence-runner check-run is excluded, not in failedChecks (#1531)", async () => {
  // gate-evidence-runner FAILURE + real checks green → ciStatus success, and the
  // runner does NOT appear in failedChecks (it is excluded as loop-derived).
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "success", name: "verify" },
          { status: "completed", conclusion: "failure", name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.ciStatus, "success");
      assert.deepEqual(result.failedChecks, []);
      assert.deepEqual(result.excludedFailureDetails, ["gate-evidence"]);
    },
  );
});

test("the prober and the detector agree on one rollup fixture (#1531)", async () => {
  // One fixture expressed in both statusCheckRollup form (for the detector's
  // deriveLoopCiStatusFromRollup) and check-runs + commit-status form (for the
  // prober's watchCiStatus). The two must derive the same status — they cannot
  // disagree about whether the loop may proceed.
  const fixture = {
    rollup: [
      { __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", name: "changes", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", name: "gate-evidence-runner", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "StatusContext", context: "gate-evidence", state: "PENDING" },
    ],
    checkRuns: [
      { status: "completed", conclusion: "success", name: "verify" },
      { status: "completed", conclusion: "success", name: "changes" },
      { status: "completed", conclusion: "success", name: "gate-evidence-runner" },
    ],
    statuses: [{ state: "pending", context: "gate-evidence" }],
  };

  const derivation = deriveLoopCiStatusFromRollup(fixture.rollup);

  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "changes", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns(fixture.checkRuns) },
        { match: ["/status"], stdout: statuses(fixture.statuses) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0 }, fastDeps(env));
      // The prober's ciStatus must match the detector's derived status.
      assert.equal(result.ciStatus, derivation.status,
        `prober ciStatus "${result.ciStatus}" must match detector status "${derivation.status}"`);
      assert.equal(result.ciStatus, "success");
    },
  );
});

test("the prober and the detector agree on a failing-check fixture (#1531)", async () => {
  // Same agreement, but with a real failure beside gate-evidence pending: both
  // must report failure so the loop does not proceed on a red check.
  const fixture = {
    rollup: [
      { __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "CheckRun", name: "changes", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "StatusContext", context: "gate-evidence", state: "PENDING" },
    ],
    checkRuns: [
      { status: "completed", conclusion: "failure", name: "verify" },
      { status: "completed", conclusion: "success", name: "changes" },
    ],
    statuses: [{ state: "pending", context: "gate-evidence" }],
  };

  const derivation = deriveLoopCiStatusFromRollup(fixture.rollup);

  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "changes", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns(fixture.checkRuns) },
        { match: ["/status"], stdout: statuses(fixture.statuses) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0 }, fastDeps(env));
      assert.equal(result.ciStatus, derivation.status,
        `prober ciStatus "${result.ciStatus}" must match detector status "${derivation.status}"`);
      assert.equal(result.ciStatus, "failure");
    },
  );
});

test("watch-ci: a cancelled gate-evidence-runner is excluded — pins the documented deadlock-resolution path (#1531)", async () => {
  // The contract doc names a cancelled/superseded runner as the exact deadlock
  // trigger the exclusion exists to resolve. CANCELLED → unsupportedCompleted →
  // status none, but the exclusion partitions it out, so ciStatus is success.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "success", name: "verify" },
          { status: "completed", conclusion: "cancelled", name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "success");
      assert.deepEqual(result.failedChecks, []);
      assert.deepEqual(result.excludedFailureDetails, []);
    },
  );
});

test("watch-ci: excludedFailureDetails dedup — both runner failure AND status failure yields single entry (#1531)", async () => {
  // Both the gate-evidence-runner check-run (failure) and the gate-evidence
  // commit-status (failure) are excluded. The Set-based dedup must produce
  // exactly ['gate-evidence'], not a duplicate pair.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["verify", "gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "completed", conclusion: "success", name: "verify" },
          { status: "completed", conclusion: "failure", name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "failure", context: "gate-evidence" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.ciStatus, "success");
      assert.deepEqual(result.excludedFailureDetails, ["gate-evidence"]);
      assert.equal(result.excludedFailureDetails.length, 1);
    },
  );
});

test("watch-ci: a head with ONLY loop-derived entries settles success after grace (no real CI to wait on, #1531)", async () => {
  // Only gate-evidence-runner (excluded) + gate-evidence status pending (excluded).
  // After exclusion: zero real check-runs, zero real statuses, no real expected
  // checks. The watcher must settle success after the grace window, NOT hang to
  // timeout on the excluded loop-derived signal.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["gate-evidence-runner", "gate-evidence"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "in_progress", conclusion: null, name: "gate-evidence-runner" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "gate-evidence" }]) },
        { match: ["check-suites"], stdout: JSON.stringify({ check_suites: [{ status: "completed", app: { slug: "github-actions" } }] }) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "none");
      assert.equal(result.attempts, 2); // grace: not the first poll
    },
  );
});

// ---------------------------------------------------------------------------
// Zero-allocation stall bail (#1631): a CI run QUEUED with zero jobs allocated
// (every check-run still `queued`, no runner picked up) is treated as stuck
// and bails after ~5 min instead of burning the full 30-min watch budget. A
// run that IS progressing (in_progress/completed) or has another provider
// pending is never bailed early.
// ---------------------------------------------------------------------------

// Advancing clock: delayImpl advances a mutable time, now() reads it. Lets a
// real inter-poll delay elapse (so the stall window can mature) without sleeping.
function advancingDeps(env) {
  let clock = 0;
  return {
    env,
    ghCommand: "gh",
    runChild: env[RUN_CHILD],
    delayImpl: async (ms) => { clock += ms; },
    now: () => clock,
  };
}

test("watch-ci bails stuck within the stall window when all check-runs are queued (#1631)", async () => {
  // Every check-run stays `queued` (zero jobs allocated, no job picked up). The
  // watcher bails "stuck" once the stall has persisted past stallBailMs instead
  // of burning the full watch budget.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build", "lint"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "queued", conclusion: null, name: "build" },
          { status: "queued", conclusion: null, name: "lint" },
        ]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 30, timeoutMs: 10_000, stallBailMs: 50 },
        advancingDeps(env),
      );
      assert.equal(result.status, "stuck");
      assert.equal(result.settled, false);
      assert.equal(result.ciStatus, "pending");
      // attempt 1 @ t=0 (stall starts), attempt 2 @ t=30, attempt 3 @ t=60 -> bail.
      assert.equal(result.attempts, 3);
    },
  );
});

test("watch-ci does NOT bail stuck when a run is progressing (in_progress, #1631)", async () => {
  // A run that IS progressing must never be bailed early: it waits out the budget
  // and reports timeout, never "stuck".
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 30, timeoutMs: 40, stallBailMs: 10 },
        advancingDeps(env),
      );
      assert.equal(result.status, "timeout");
      assert.notEqual(result.status, "stuck");
    },
  );
});

test("watch-ci does NOT bail stuck when another provider is pending (commit-status, #1631)", async () => {
  // Check-runs all queued, BUT a commit-status (e.g. CircleCI) is pending - CI IS
  // progressing on another provider, so the watcher must not bail. It waits out
  // the budget and reports timeout, never "stuck".
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([{ state: "pending", context: "ci/circleci: build" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 30, timeoutMs: 40, stallBailMs: 10 },
        advancingDeps(env),
      );
      assert.equal(result.status, "timeout");
      assert.notEqual(result.status, "stuck");
    },
  );
});

test("watch-ci bails stuck when check-runs are queued and another provider already succeeded (#1665)", async () => {
  // Mixed-provider stall: every check-run stays queued (zero allocation) while a
  // commit-status provider (e.g. CircleCI) already reported success — nobody is
  // actively progressing, so the watcher bails "stuck" after the stall window
  // instead of burning the full budget waiting on an unallocated queue.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build", "lint"]) },
        { match: ["check-runs"], stdout: checkRuns([
          { status: "queued", conclusion: null, name: "build" },
          { status: "queued", conclusion: null, name: "lint" },
        ]) },
        { match: ["/status"], stdout: statuses([{ state: "success", context: "ci/circleci: build" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 30, timeoutMs: 10_000, stallBailMs: 50 },
        advancingDeps(env),
      );
      assert.equal(result.status, "stuck");
      assert.equal(result.settled, false);
      assert.equal(result.ciStatus, "pending");
      // attempt 1 @ t=0 (stall starts), attempt 2 @ t=30, attempt 3 @ t=60 -> bail.
      assert.equal(result.attempts, 3);
    },
  );
});

test("watch-ci settles failure, not stuck, when check-runs are queued and another provider failed (#1665)", async () => {
  // Failure variant of the mixed-provider case: a terminal failure commit-status
  // beside an unallocated queue settles the combined CI status as failure before
  // the stall branch is ever consulted — the watcher reports the failure rather
  // than a stall bail.
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([{ state: "failure", context: "ci/circleci: build" }]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 30, timeoutMs: 10_000, stallBailMs: 50 },
        advancingDeps(env),
      );
      assert.equal(result.ciStatus, "failure");
      assert.equal(result.settled, true);
      assert.notEqual(result.status, "stuck");
    },
  );
});

test("watch-ci resets the stall when a stuck run starts progressing and settles success (#1631)", async () => {
  // Polls 1-2: all queued (stall accumulates but under the bail window). Poll 3:
  // the run starts progressing and completes success. Must settle success, NOT
  // bail stuck - the stall window resets the moment a job is picked up.
  let checkRunsCount = 0;
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        {
          match: ["check-runs"],
          stdout: () => checkRuns([checkRunsCount++ < 2
            ? { status: "queued", conclusion: null, name: "build" }
            : { status: "completed", conclusion: "success", name: "build" }]),
        },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 30, timeoutMs: 10_000, stallBailMs: 100 },
        advancingDeps(env),
      );
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.attempts, 3);
    },
  );
});

// ---------------------------------------------------------------------------
// Commit-scoped mode (--commit): the post-merge "main jobs green" read. Stubs
// `gh run list --commit <oid>` (GitHub Actions workflow runs), the API this
// mode reads instead of the PR path's check-runs/commit-status combo.
// ---------------------------------------------------------------------------

function runList(runs) {
  return JSON.stringify(runs);
}

// `expectedCommit`, when given, pins that every recorded gh invocation was
// literally `gh run list ... --commit <expectedCommit>` — without this, a
// stub that silently stopped being called (or the code under test invoking a
// different gh subcommand) would still pass every route/response assertion.
async function withGhRunListStub(routes, fn, { expectedCommit } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-commit-ci-"));
  try {
    const ghPath = path.join(tempDir, "gh");
    const counterPath = path.join(tempDir, "runlist-counter.txt");
    const argvLogPath = path.join(tempDir, "runlist-argv.log");
    await writeFile(counterPath, "0", "utf8");
    await writeFile(argvLogPath, "", "utf8");
    const script = [
      "#!/usr/bin/env node",
      'const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");',
      `const routes = ${JSON.stringify(routes)};`,
      `const counterPath = ${JSON.stringify(counterPath)};`,
      `const argvLogPath = ${JSON.stringify(argvLogPath)};`,
      'const argv = process.argv.slice(2);',
      'appendFileSync(argvLogPath, JSON.stringify(argv) + "\\n");',
      'const i = Number(readFileSync(counterPath, "utf8").trim() || "0");',
      'writeFileSync(counterPath, String(i + 1));',
      'const idx = Math.min(i, routes.length - 1);',
      'const route = routes[idx];',
      'process.stdout.write(route.stdout);',
      'process.exit(route.exitCode ?? 0);',
      "",
    ].join("\n");
    await writeFile(ghPath, script, "utf8");
    await chmod(ghPath, 0o755);
    // The commit path ignores an injected runChild; the stub flag keeps this fake gh off the shared throttle.
    const env = { ...process.env, DEV_LOOPS_GH_STUB: "1", PATH: [tempDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter) };
    useGhBridge(runGhStub(ghPath));
    const result = await fn(env);
    if (expectedCommit !== undefined) {
      const invocations = (await readFile(argvLogPath, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.ok(invocations.length > 0, "gh run list was never invoked");
      for (const argv of invocations) {
        assert.deepEqual(argv.slice(0, 2), ["run", "list"], `expected "gh run list", got "gh ${argv.join(" ")}"`);
        assert.equal(argv[argv.indexOf("--commit") + 1], expectedCommit);
      }
    }
    return result;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("watch-commit-ci settles success when every workflow run completes cleanly", async () => {
  await withGhRunListStub(
    [{ stdout: runList([
      { name: "verify", status: "completed", conclusion: "success" },
      { name: "pages", status: "completed", conclusion: "neutral" },
    ]) }],
    async (env) => {
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-1", pollIntervalMs: 10, timeoutMs: 100 },
        fastDeps(env),
      );
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "success");
      assert.equal(result.commit, "sha-main-1");
      assert.deepEqual(result.failedRuns, []);
      assert.equal(result.runCount, 2);
    },
    { expectedCommit: "sha-main-1" },
  );
});

test("watch-commit-ci settles failure and reports the failing run", async () => {
  await withGhRunListStub(
    [{ stdout: runList([
      { name: "verify", status: "completed", conclusion: "success" },
      { name: "pages", status: "completed", conclusion: "failure" },
    ]) }],
    async (env) => {
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-2", pollIntervalMs: 10, timeoutMs: 100 },
        fastDeps(env),
      );
      assert.equal(result.status, "failure");
      assert.equal(result.settled, true);
      assert.equal(result.ciStatus, "failure");
      assert.deepEqual(result.failedRuns, [{ name: "pages", conclusion: "failure" }]);
    },
    { expectedCommit: "sha-main-2" },
  );
});

test("watch-commit-ci returns timeout while a run is still in_progress past the budget", async () => {
  await withGhRunListStub(
    [{ stdout: runList([{ name: "verify", status: "in_progress", conclusion: null }]) }],
    async (env) => {
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-3", pollIntervalMs: 10, timeoutMs: 25 },
        fastDeps(env),
      );
      assert.equal(result.status, "timeout");
      assert.equal(result.settled, false);
      assert.equal(result.ciStatus, "pending");
    },
    { expectedCommit: "sha-main-3" },
  );
});

test("watch-commit-ci stops polling once slow reads push elapsed time past the budget", async () => {
  await withGhRunListStub(
    [{ stdout: runList([{ name: "verify", status: "in_progress", conclusion: null }]) }],
    async (env) => {
      let clock = 0;
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-5", pollIntervalMs: 10, timeoutMs: 100 },
        { ...fastDeps(env), now: () => { const t = clock; clock += 500; return t; } },
      );
      assert.equal(result.status, "timeout");
      assert.equal(result.attempts, 11);
    },
    { expectedCommit: "sha-main-5" },
  );
});

test("watch-commit-ci single check (timeout-ms 0) reports live pending without waiting", async () => {
  await withGhRunListStub(
    [{ stdout: runList([{ name: "verify", status: "queued", conclusion: null }]) }],
    async (env) => {
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-4", pollIntervalMs: 10, timeoutMs: 0 },
        fastDeps(env),
      );
      assert.equal(result.status, "pending");
      assert.equal(result.attempts, 1);
    },
    { expectedCommit: "sha-main-4" },
  );
});

test("watch-commit-ci transitions pending -> success across polls", async () => {
  await withGhRunListStub(
    [
      { stdout: runList([{ name: "verify", status: "in_progress", conclusion: null }]) },
      { stdout: runList([{ name: "verify", status: "completed", conclusion: "success" }]) },
    ],
    async (env) => {
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-5", pollIntervalMs: 10, timeoutMs: 100 },
        fastDeps(env),
      );
      assert.equal(result.status, "success");
      assert.equal(result.attempts, 2);
    },
    { expectedCommit: "sha-main-5" },
  );
});

test("watch-commit-ci reports pending when gh run list returns no runs yet", async () => {
  await withGhRunListStub(
    [{ stdout: runList([]) }],
    async (env) => {
      const result = await watchCommitCiStatus(
        { repo: "owner/repo", commit: "sha-main-6", pollIntervalMs: 10, timeoutMs: 0 },
        fastDeps(env),
      );
      assert.equal(result.status, "pending");
      assert.equal(result.ciStatus, "pending");
      assert.equal(result.runCount, 0);
    },
    { expectedCommit: "sha-main-6" },
  );
});

test("watch-commit-ci throws when gh run list does not return a JSON array", async () => {
  await withGhRunListStub(
    [{ stdout: JSON.stringify({ not: "an array" }) }],
    async (env) => {
      await assert.rejects(
        () => watchCommitCiStatus(
          { repo: "owner/repo", commit: "sha-main-7", pollIntervalMs: 10, timeoutMs: 0 },
          fastDeps(env),
        ),
        /no field workflow_runs/,
      );
    },
    { expectedCommit: "sha-main-7" },
  );
});

test("watch-commit-ci CLI: --commit and --pr are mutually exclusive", () => {
  assert.throws(
    () => parseCiWatchCliArgs(["--repo", "owner/repo", "--pr", "7", "--commit", "sha-a"]),
    /mutually exclusive/i,
  );
});

test("watch-commit-ci CLI: whitespace-only --commit is rejected at parse (not passed to gh)", () => {
  assert.throws(
    () => parseCiWatchCliArgs(["--repo", "owner/repo", "--commit", "   "]),
    /--commit must not be empty or whitespace-only/,
  );
});

test("watch-commit-ci CLI: --commit alone (no --pr) parses", () => {
  const options = parseCiWatchCliArgs(["--repo", "owner/repo", "--commit", "sha-a"]);
  assert.equal(options.commit, "sha-a");
  assert.equal(options.pr, undefined);
});

test("watch-ci single check (timeout-ms 0) on an all-queued run reports pending, never stuck (#1631)", async () => {
  // No waiting budget -> no stall window can mature -> a single live check of an
  // all-queued head reports the live "pending" state, never bails "stuck".
  await withGhStub(
    {
      routes: [
        { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
        { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
        { match: ["/status"], stdout: statuses([]) },
      ],
    },
    async (env) => {
      const result = await watchCiStatus(
        { repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 0, stallBailMs: 1 },
        fastDeps(env),
      );
      assert.equal(result.status, "pending");
      assert.equal(result.attempts, 1);
    },
  );
});

test("probe-ci-status parses --timeout in seconds", () => {
  const base = ["--repo", "o/r", "--pr", "1"];
  assert.equal(parseCiWatchCliArgs([...base, "--timeout", "0"]).timeoutMs, 0);
  assert.equal(parseCiWatchCliArgs([...base, "--timeout", "0.1"]).timeoutMs, 100);
  assert.equal(parseCiWatchCliArgs([...base, "--timeout", "60"]).timeoutMs, 60_000);
});

test("probe-ci-status --baseline-sha accepts a 40-hex SHA and rejects empty, blank, short, 64-hex and uppercase values", () => {
  const base = ["--repo", "owner/repo", "--pr", "7"];
  assert.equal(parseCiWatchCliArgs([...base, "--baseline-sha", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]).baselineSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  for (const bad of ["", " ", "abc123", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".toUpperCase()]) {
    assert.throws(() => parseCiWatchCliArgs([...base, "--baseline-sha", bad]), /--baseline-sha must be a full 40-character lowercase hex SHA|Missing value for --baseline-sha/, JSON.stringify(bad));
  }
});

test("probe-ci-status capped call returns pending and the re-issue keeps the baseline head and the stall start (GATE-EXEC-BOUNDED-WAIT-CAP)", async () => {
  const queued = (sha) => [
    { match: ["pr", "view"], stdout: prView(sha, ["build"]) },
    { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
    { match: ["/status"], stdout: statuses([]) },
  ];
  const sink = () => { let text = ""; return { write: (c) => { text += c; return true; }, text: () => text }; };
  const call = async (argv, routes, startMs) => {
    let clock = startMs;
    const stdout = sink();
    await withGhStub({ routes }, (env) => runCli(argv, {
      stdout, stderr: sink(), env, ghCommand: "gh", runChild: env[RUN_CHILD], delayImpl: async (ms) => { clock += ms; }, now: () => clock,
    }));
    return JSON.parse(stdout.text());
  };
  const argv = ["--repo", "owner/repo", "--pr", "7", "--poll-interval-ms", "30000", "--timeout", "600"];
  const first = await call(argv, queued("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), 1_000_000);
  assert.equal(first.status, "timeout");
  assert.equal(first.outcome, "pending");
  // Polls at 0, 30, ... 150 s end the slice at 150 s: the re-issue deducts that elapsed time, not the 170 s cap.
  assert.equal(first.remainingTimeoutSeconds, 450);
  assert.match(first.reissue, /^dev-loops-run --repo-root \S+ scripts\/github\/probe-ci-status\.mjs --repo owner\/repo --pr 7 --poll-interval-ms 30000 --baseline-sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --stall-started-at-ms 1000000 --timeout 450$/);
  const resumed = first.reissue.split(" ").slice(4);
  // A push between the calls is not absorbed: the carried baseline sees the new head.
  assert.equal((await call(resumed, queued("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), 1_175_000)).status, "changed");
  // The carried stall start matures across calls: 300 s after the first call's stall began.
  const stuck = await call(resumed, queued("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), 1_175_000);
  assert.equal(stuck.status, "stuck");
  assert.equal(parseCiWatchCliArgs(resumed).baselineSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
});

test("probe-ci-status --timeout 30 with the default poll on pending CI performs one poll (GATE-EXEC-BOUNDED-WAIT-CAP)", async () => {
  const sink = () => { let text = ""; return { write: (c) => { text += c; return true; }, text: () => text }; };
  const routes = [
    { match: ["pr", "view"], stdout: prView("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["build"]) },
    { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
    { match: ["/status"], stdout: statuses([]) },
  ];
  let clock = 1_000_000;
  const stdout = sink();
  await withGhStub({ routes }, (env) => runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "30"], {
    stdout, stderr: sink(), env, ghCommand: "gh", runChild: env[RUN_CHILD], delayImpl: async (ms) => { clock += ms; }, now: () => clock,
  }));
  const result = JSON.parse(stdout.text());
  assert.equal(result.status, "timeout");
  assert.equal(result.attempts, 1);
});

test("probe-ci-status capped call whose slice overruns the requested budget returns no re-issue (GATE-EXEC-BOUNDED-WAIT-CAP)", async () => {
  const sink = () => { let text = ""; return { write: (c) => { text += c; return true; }, text: () => text }; };
  const routes = [
    { match: ["pr", "view"], stdout: prView("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["build"]) },
    { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
    { match: ["/status"], stdout: statuses([]) },
  ];
  let clock = 1_000_000;
  const stdout = sink();
  // The budget is just above the cap; slow reads (the delay overshoots) leave no budget to hand on.
  await withGhStub({ routes }, (env) => runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "171"], {
    stdout, stderr: sink(), env, ghCommand: "gh", runChild: env[RUN_CHILD], delayImpl: async (ms) => { clock += ms + 100_000; }, now: () => clock,
  }));
  const result = JSON.parse(stdout.text());
  assert.equal(result.status, "timeout");
  assert.equal(result.reissue, undefined);
});

// GraphQL `pr view` is rate limited; the REST pulls endpoint still answers.
function graphqlLimitedRoutes(checkRunItems) {
  return [
    { match: ["pr", "view"], exitCode: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." },
    { match: ["repos/owner/repo/pulls/7"], stdout: JSON.stringify({ head: { sha: "sha-a" } }) },
    { match: ["check-runs"], stdout: checkRuns(checkRunItems) },
    { match: ["/status"], stdout: statuses([]) },
  ];
}

test("watch-ci reads the head SHA over REST when GraphQL is rate limited and still returns the check result", async () => {
  await withGhStub(
    { routes: graphqlLimitedRoutes([{ status: "completed", conclusion: "failure", name: "lint" }]) },
    async (env) => {
      const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, fastDeps(env));
      assert.equal(result.status, "failure");
      assert.equal(result.headSha, "sha-a");
      assert.deepEqual(result.failedChecks, [{ name: "lint" }]);
    },
  );
});

test("watch-ci never settles a check-less head green when the REST head read has no known expected checks", async () => {
  await withGhStub({ routes: graphqlLimitedRoutes([]) }, async (env) => {
    let clock = 1_000;
    const result = await watchCiStatus(
      { repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 },
      { ...fastDeps(env), now: () => clock, delayImpl: async (ms) => { clock += ms; } },
    );
    assert.equal(result.status, "timeout");
    assert.equal(result.ciStatus, "none");
    assert.equal(result.settled, false);
  });
});

test("watch-ci counts a new failing check-run on the REST head read instead of reusing earlier rollup names", async () => {
  let prViews = 0;
  const runChild = async (_command, args) => {
    const argv = args.join(" ");
    if (argv.startsWith("pr view")) {
      prViews += 1;
      if (prViews === 1) return { code: 0, stdout: JSON.stringify({ headRefOid: "sha-a", statusCheckRollup: [{ name: "build" }] }), stderr: "" };
      return { code: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." };
    }
    if (argv.includes("repos/owner/repo/pulls/7")) return { code: 0, stdout: JSON.stringify({ head: { sha: "sha-a" } }), stderr: "" };
    if (argv.includes("check-runs")) {
      return { code: 0, stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }, { status: "completed", conclusion: "failure", name: "test" }]), stderr: "" };
    }
    if (argv.includes("/status")) return { code: 0, stdout: statuses([]), stderr: "" };
    return { code: 97, stdout: "", stderr: `unexpected gh args: ${argv}` };
  };
  const result = await watchCiStatus({ repo: "owner/repo", pr: 7, pollIntervalMs: 10, timeoutMs: 100 }, { env: {}, ghCommand: "gh", runChild: useGhBridge(runChild), delayImpl: async () => {}, now: () => 1_000 });
  assert.equal(result.status, "failure");
  assert.deepEqual(result.failedChecks, [{ name: "test" }]);
});
