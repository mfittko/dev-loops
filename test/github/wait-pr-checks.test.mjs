import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runMain, runNode as runNodeHelper, useGhBridge } from "../_helpers.mjs";
import { githubPreloadEnv } from "../_github-fake-preload.mjs";
import { REPLACED_CHECK_RUNS, REPLACED_RUNS, workflowRun } from "./_replaced-run-fixture.mjs";

import { exitCodeForWaitResult, parseWaitPrChecksCliArgs, runCli as entry } from "../../scripts/github/wait-pr-checks.mts";
import { claimRunnerOwnership, ensureAsyncRunnerOwnership, handoffRunnerOwnership, loadRunnerCoordinationState } from "../../scripts/loop/_pr-runner-coordination.mts";
import { runCli as probeEntry, watchCiStatus } from "../../scripts/github/probe-ci-status.mts";

const launcher = path.resolve(".claude/bin/dev-loops-run");

const runCli = async (argv, io) => (await runMain(entry, argv, io)).code;

const scriptPath = path.resolve("scripts/github/wait-pr-checks.mts");
const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

function prView(headSha, checkNames = []) {
  return JSON.stringify({ headRefOid: headSha, statusCheckRollup: checkNames.map((name) => ({ name })) });
}
function checkRuns(runs) {
  return JSON.stringify({ check_runs: runs });
}
function statuses(items) {
  return JSON.stringify({ statuses: items });
}

// Router-style gh stub (matches each call's args against a rule and returns its
// stdout), mirroring probe-ci-status.test.mjs's harness: repeatable across
// polls and safe under the concurrent check-runs/status Promise.all calls
// inside watchCiStatus.
async function withGhStub(routes, fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-wait-pr-checks-"));
  try {
    const ghPath = path.join(tempDir, "gh");
    const script = [
      "#!/usr/bin/env node",
      `const routes = ${JSON.stringify(routes)};`,
      'const argv = process.argv.slice(2).join(" ");',
      'function match(needles) { return needles.every((n) => argv.includes(n)); }',
      'for (const r of routes) {',
      '  if (match(r.match)) { process.stdout.write(r.stdout); process.exit(r.exitCode ?? 0); }',
      '}',
      // A head without workflow runs, unless a route above says otherwise.
      `if (argv.includes("/actions/runs?head_sha=")) { process.stdout.write('{"workflow_runs":[]}'); process.exit(0); }`,
      'process.stderr.write(`unexpected gh args: ${argv}\\n`); process.exit(97);',
      "",
    ].join("\n");
    await writeFile(ghPath, script, "utf8");
    await chmod(ghPath, 0o755);
    const env = githubPreloadEnv(ghPath, { ...process.env, DEV_LOOPS_GH_STUB: "1", PATH: [tempDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter) });
    return await fn(env);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function makeStream() {
  const chunks = [];
  return { write: (s) => { chunks.push(s); }, text: () => chunks.join("") };
}

async function withPollingGh(routes, fn) {
  const sha = JSON.parse(routes[0].stdout).headRefOid;
  const args = [
    ["pr", "view", "7", "--repo", "owner/repo", "--json", "headRefOid,statusCheckRollup"],
    ["api", "--paginate", "--slurp", `repos/owner/repo/commits/${sha}/check-runs?per_page=100`],
    ["api", "--paginate", "--slurp", `repos/owner/repo/commits/${sha}/status?per_page=100`],
    ["api", "--paginate", "--slurp", `repos/owner/repo/commits/${sha}/check-suites?per_page=100`],
  ];
  const responses = new Map(args.map((argv, i) => [JSON.stringify(argv), routes[i]]));
  return fn(useGhBridge(async (command, argv) => {
    assert.equal(command, "gh", "unexpected executable");
    if (argv.at(-1) === `repos/owner/repo/actions/runs?head_sha=${sha}&per_page=100`) return { code: 0, stdout: '{"workflow_runs":[]}', stderr: "" };
    const route = responses.get(JSON.stringify(argv));
    assert.ok(route, `unexpected gh args: ${JSON.stringify(argv)}`);
    return { code: route.exitCode ?? 0, stdout: route.stdout, stderr: "" };
  }));
}

// headsNeverCheckless is pinned off so the repo's own `.devloops` opt-in does not leak into these tests.
const fastDeps = (env) => ({ env, ghCommand: "gh", delayImpl: async () => {}, now: () => 1_000, headsNeverCheckless: false });

for (const [label, runs, checks, exit] of [
  ["a cancelled run that a later green run replaced exits green", REPLACED_RUNS, REPLACED_CHECK_RUNS, 0],
  ["a green old run beside an unfinished run without checks stays unsettled", [workflowRun({ conclusion: "success" }), workflowRun({ id: 2, run_number: 2, status: "in_progress", conclusion: null })], [{ status: "completed", conclusion: "success", name: "verify" }], 2],
]) {
  test(`wait-pr-checks: ${label}`, async () => {
    await withGhStub([
      { match: ["pr", "view"], stdout: prView("sha-a", ["verify"]) },
      { match: ["/actions/runs?head_sha=sha-a"], stdout: JSON.stringify({ workflow_runs: runs }) },
      { match: ["commits/sha-a/check-runs"], stdout: checkRuns(checks) },
      { match: ["commits/sha-a/status"], stdout: statuses([]) },
    ], async (env) => {
      const { code } = await runNode(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { env });
      assert.equal(code, exit);
    });
  });
}

test("the help of both watchers and both contracts state the replaced-run rule", async () => {
  const probe = await runNodeHelper(path.resolve("scripts/github/probe-ci-status.mts"), ["--help"]);
  const wait = await runNode(["--help"]);
  for (const text of [probe.stdout, wait.stdout, await readFile("skills/docs/copilot-ci-status-contract.md", "utf8")]) {
    assert.match(text, /A check of a replaced workflow run does not count/);
  }
  assert.match(await readFile("skills/docs/merge-preconditions.md", "utf8"), /copilot-ci-status-contract\.md#replaced-workflow-runs/);
});

test("wait-pr-checks reports mixed check state on the current head without settling a green aggregate", async () => {
  const completed_at = "2026-11-20T12:00:00Z";
  const mixed = { name: "build", status: "in_progress", conclusion: "success", completed_at };
  await withGhStub(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
      { match: ["commits/sha-a/check-runs"], stdout: checkRuns([mixed]) },
      { match: ["commits/sha-a/status"], stdout: JSON.stringify({ state: "success", statuses: [] }) },
    ],
    async (env) => {
      const { code, stdout } = await runNode(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { env });
      assert.equal(code, 2);
      const result = JSON.parse(stdout);
      assert.equal(result.headSha, "sha-a");
      assert.equal(result.status, "pending");
      assert.equal(result.ciStatus, "pending");
      assert.equal(result.settled, false);
      assert.deepEqual(result.failedChecks, []);
      assert.deepEqual(result.checkStateMismatches, [{
        ...mixed,
        reason: "Check remains pending because GitHub reports it as in_progress despite success and a completion time.",
      }]);
      const help = await runNode(["--help"]);
      assert.match(help.stdout, /checkStateMismatches/);
    },
  );
});

test("wait-pr-checks names the rerun recovery for a mismatch owned by an Actions run, and only then", async () => {
  const mixed = { name: "image", status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z" };
  const owned = { ...mixed, details_url: "https://github.com/o/r/actions/runs/123/job/456" };
  for (const [runs, recovery] of [
    [[owned], "dev-loops-run scripts/github/rerun-failed-ci.mjs --repo owner/repo --pr 7 --head-sha sha-a --run-id 123 --check-state-mismatch"],
    [[mixed], undefined],
    [[{ ...mixed, details_url: "https://ci.example.com/builds/9" }], undefined],
    [[{ name: "build", status: "in_progress", conclusion: null }], undefined],
  ]) {
    await withPollingGh([
      { stdout: prView("sha-a", ["image", "build"]) },
      { stdout: checkRuns(runs) },
      { stdout: statuses([]) },
    ], async (runChild) => {
      const stdout = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), runChild });
      const result = JSON.parse(stdout.text());
      assert.equal(code, 2);
      assert.equal(result.settled, false);
      assert.equal(result.ciStatus, "pending");
      assert.equal(result.recovery, recovery);
      assert.equal(Object.hasOwn(result, "recovery"), recovery !== undefined);
    });
  }
  const help = await runNode(["--help"]);
  assert.match(help.stdout, /carries both "reissue" and "recovery", run the\s+"recovery" first/);
});

test("wait-pr-checks carries no recovery when a mismatch sits next to a failed check", async () => {
  const owned = { name: "image", status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z", details_url: "https://github.com/o/r/actions/runs/123/job/456" };
  await withPollingGh([
    { stdout: prView("sha-a", ["image", "lint"]) },
    { stdout: checkRuns([owned, { name: "lint", status: "completed", conclusion: "failure" }]) },
    { stdout: statuses([]) },
  ], async (runChild) => {
    const stdout = makeStream();
    const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), runChild });
    const result = JSON.parse(stdout.text());
    assert.equal(code, 1);
    assert.equal(result.status, "failure");
    assert.ok(!Object.hasOwn(result, "recovery"));
  });
});

test("wait-pr-checks names the next wait, not the rerun, as the recovery of a changed result", async () => {
  const owned = { name: "image", status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z", details_url: "https://github.com/o/r/actions/runs/123/job/456" };
  let views = 0;
  const stdout = makeStream();
  const runChild = async (_command, args) => {
    const argv = args.join(" ");
    if (argv.startsWith("pr view")) { views += 1; return { code: 0, stdout: prView(views === 1 ? "sha-a" : "sha-b", ["image"]), stderr: "" }; }
    return { code: 0, stderr: "", stdout: argv.includes("check-runs") ? checkRuns([owned]) : statuses([]) };
  };
  useGhBridge(runChild);
  await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), runChild });
  assert.equal(JSON.parse(stdout.text()).status, "changed");
  assert.match(JSON.parse(stdout.text()).recovery, /^dev-loops-run --repo-root \S+ scripts\/github\/wait-pr-checks\.mjs --repo owner\/repo --pr 7 --timeout 0$/);
});

test("wait-pr-checks omits mixed-state diagnostics for active, completed, invalid-time and excluded checks", async () => {
  const mixed = { status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z" };
  for (const [run, expectedCode, expectedStatus] of [
    [{ name: "build", status: "in_progress", conclusion: null }, 2, "pending"],
    [{ name: "build", status: "completed", conclusion: "success", completed_at: mixed.completed_at }, 0, "success"],
    [{ name: "build", ...mixed, completed_at: "invalid" }, 2, "pending"],
    [{ name: "build", ...mixed, completed_at: "0" }, 2, "pending"],
    [{ name: "build", ...mixed, completed_at: "2026-99-20T12:00:00Z" }, 2, "pending"],
    [{ name: "build", ...mixed, completed_at: null }, 2, "pending"],
    [{ name: "build", ...mixed, completed_at: 123 }, 2, "pending"],
    [{ name: "build", ...mixed, conclusion: null }, 2, "pending"],
    [{ name: "build", ...mixed, status: "queued" }, 2, "pending"],
    [{ name: "hidden", ...mixed }, 0, "success"],
    [{ name: "gate-evidence", ...mixed }, 0, "success"],
    [{ name: "gate-evidence-runner", ...mixed }, 0, "success"],
    [{ name: "gate-evidence-reporter", ...mixed }, 0, "success"],
    [{ name: "head-declared-keys", ...mixed }, 0, "success"],
    [null, 2, "pending"],
  ]) {
    const runs = run === null || run.name === "build" ? [run] : [{ name: "build", status: "completed", conclusion: "success" }, run];
    await withPollingGh([
      { stdout: prView("sha-a", run === null ? [] : ["build"]) },
      { stdout: checkRuns(runs) },
      { stdout: statuses([]) },
    ], async (runChild) => {
      const stdout = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), runChild });
      const result = JSON.parse(stdout.text());
      assert.equal(code, expectedCode, JSON.stringify(run));
      assert.equal(result.status, expectedStatus);
      assert.equal(result.settled, expectedCode === 0);
      assert.ok(!Object.hasOwn(result, "checkStateMismatches"), JSON.stringify(run));
      assert.deepEqual(result.failedChecks, []);
    });
  }
});

test("wait-pr-checks gives an unnamed mixed check an unknown name", async () => {
  const stdout = makeStream();
  await withPollingGh([
    { stdout: prView("sha-a", []) },
    { stdout: checkRuns([{ status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z" }]) },
    { stdout: statuses([]) },
  ], async (runChild) => {
    const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), runChild });
    assert.equal(code, 2);
    assert.equal(JSON.parse(stdout.text()).checkStateMismatches[0].name, "unknown");
  });
});

test("wait-pr-checks scopes mixed-state diagnostics to the refreshed head after a push", async () => {
  let views = 0;
  const stdout = makeStream();
  const runChild = async (_command, args) => {
    const argv = args.join(" ");
    if (argv.startsWith("pr view")) {
      views += 1;
      return { code: 0, stdout: prView(views === 1 ? "sha-a" : "sha-b", ["new-build"]), stderr: "" };
    }
    if (argv.includes("/actions/runs?head_sha=sha-b")) return { code: 0, stdout: '{"workflow_runs":[]}', stderr: "" };
    assert.ok(argv.includes("commits/sha-b/"), argv);
    return { code: 0, stderr: "", stdout: argv.includes("check-runs")
      ? checkRuns([{ name: "new-build", status: "in_progress", conclusion: "success", completed_at: "2026-11-20T12:00:00Z" }])
      : statuses([]) };
  };
  useGhBridge(runChild);
  const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), runChild });
  const result = JSON.parse(stdout.text());
  assert.equal(code, 2);
  assert.equal(result.status, "changed");
  assert.equal(result.headSha, "sha-b");
  assert.equal(result.settled, false);
  assert.equal(result.checkStateMismatches[0].name, "new-build");
});

test("wait-pr-checks exits 0 with status success when all checks pass", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const stderr = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "5"], { stdout, stderr, ...fastDeps(), runChild });
      assert.equal(code, 0);
      const result = JSON.parse(stdout.text());
      assert.equal(result.status, "success");
      assert.equal(result.settled, true);
      assert.deepEqual(result.failedChecks, []);
    },
  );
});

test("wait-pr-checks settles success when a cancelled job has a successful same-name twin", async () => {
  const sha = "sha-twin";
  const run = (id, suiteId, conclusion) => ({
    id,
    name: "platform-go",
    head_sha: sha,
    status: "completed",
    conclusion,
    started_at: "2026-11-23T10:00:00Z",
    completed_at: "2026-11-23T10:05:00Z",
    app: { slug: "github-actions" },
    check_suite: { id: suiteId },
  });
  const rollup = (conclusion) => ({
    __typename: "CheckRun",
    name: "platform-go",
    status: "COMPLETED",
    conclusion,
    workflowName: "ci",
  });
  const view = JSON.stringify({ headRefOid: sha, statusCheckRollup: [rollup("CANCELLED"), rollup("SUCCESS")] });
  await withPollingGh(
    [
      { stdout: view },
      { stdout: JSON.stringify([{ total_count: 2, check_runs: [run(1, 11, "cancelled"), run(2, 12, "success")] }]) },
      { stdout: JSON.stringify([{ state: "pending", total_count: 0, statuses: [] }]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const code = await runCli(
        ["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "5"],
        { stdout, stderr: makeStream(), env: {}, ghCommand: "gh", runChild, delayImpl: async () => {}, now: () => 1_000 },
      );
      assert.equal(code, 0);
      const result = JSON.parse(stdout.text());
      assert.equal(result.status, "success");
      assert.equal(result.ciStatus, "success");
      assert.equal(result.settled, true);
    },
  );
});

test("wait-pr-checks exits 1 immediately with status failure when a check fails", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", ["lint"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "failure", name: "lint" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const stderr = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "5"], { stdout, stderr, ...fastDeps(), runChild });
      assert.equal(code, 1);
      const result = JSON.parse(stdout.text());
      assert.equal(result.status, "failure");
      assert.deepEqual(result.failedChecks, [{ name: "lint" }]);
    },
  );
});

test("wait-pr-checks exits 2 when CI stays pending past the wait budget (timeout)", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const stderr = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "2"], { stdout, stderr, ...fastDeps(), runChild });
      assert.equal(code, 2);
      const result = JSON.parse(stdout.text());
      assert.equal(result.status, "timeout");
      assert.equal(result.settled, false);
    },
  );
});

test("wait-pr-checks caps one call at 170 s, returns pending (exit 2) with the re-issue command, and the re-issue resumes to success", async () => {
  const pendingRoutes = [
    { match: ["pr", "view"], stdout: prView("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["build"]) },
    { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
    { match: ["/status"], stdout: statuses([]) },
  ];
  const argv = ["--repo", "owner/repo", "--pr", "7", "--poll", "10", "--no-claim", "--timeout", "600"];
  let reissue;
  await withPollingGh(pendingRoutes, async (runChild) => {
    await assert.rejects(() => runChild("node", []), /unexpected executable/);
    await assert.rejects(() => runChild("gh", ["pr", "view", "8"]), /unexpected gh args/);
    let t = 0;
    const stdout = makeStream();
    const code = await runCli(argv, { stdout, stderr: makeStream(), runChild, ghCommand: "gh", now: () => t, delayImpl: async (ms) => { t += ms; } });
    const result = JSON.parse(stdout.text());
    assert.equal(code, 2);
    assert.ok(t <= 170_000 + 10_000, `waited ${t} ms`);
    assert.equal(result.status, "timeout");
    assert.equal(result.outcome, "pending");
    assert.equal(result.remainingTimeoutSeconds, 430);
    assert.match(result.reissue, /^dev-loops-run --repo-root \S+ scripts\/github\/wait-pr-checks\.mjs --repo owner\/repo --pr 7 --poll 10 --no-claim --baseline-sha aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --timeout 430$/);
    reissue = result.reissue;
  });
  const resumed = reissue.split(" ").slice(4);
  // A push between the calls is not absorbed: the carried baseline sees the new head.
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", ["build"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const code = await runCli(resumed, { stdout, stderr: makeStream(), ...fastDeps(), runChild });
      assert.equal(code, 2);
      assert.equal(JSON.parse(stdout.text()).status, "changed");
    },
  );
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["build"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const code = await runCli(resumed, { stdout, stderr: makeStream(), ...fastDeps(), runChild });
      assert.equal(code, 0);
      assert.equal(JSON.parse(stdout.text()).outcome, undefined);
    },
  );
});

test("wait-pr-checks carries the stall start in the re-issue and the resumed call matures to stuck", async () => {
  const queued = [
    { match: ["pr", "view"], stdout: prView("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["build"]) },
    { match: ["check-runs"], stdout: checkRuns([{ status: "queued", conclusion: null, name: "build" }]) },
    { match: ["/status"], stdout: statuses([]) },
  ];
  const call = (argv, startMs) => withPollingGh(queued, async (runChild) => {
    let t = startMs;
    const stdout = makeStream();
    await runCli(argv, { stdout, stderr: makeStream(), runChild, ghCommand: "gh", now: () => t, delayImpl: async (ms) => { t += ms; } });
    return JSON.parse(stdout.text());
  });
  const first = await call(["--repo", "owner/repo", "--pr", "7", "--poll", "10", "--timeout", "600"], 1_000_000);
  assert.equal(first.outcome, "pending");
  assert.match(first.reissue, /--stall-started-at-ms 1000000 /);
  const stuck = await call(first.reissue.split(" ").slice(4), 1_175_000);
  assert.equal(stuck.status, "stuck");
});

test("wait-pr-checks --baseline-sha accepts a 40-hex SHA and rejects empty, blank, short, 64-hex and uppercase values", () => {
  const base = ["--repo", "owner/repo", "--pr", "7"];
  assert.equal(parseWaitPrChecksCliArgs([...base, "--baseline-sha", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]).baselineSha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  for (const bad of ["", " ", "abc123", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".toUpperCase()]) {
    assert.throws(() => parseWaitPrChecksCliArgs([...base, "--baseline-sha", bad]), /--baseline-sha must be a full 40-character lowercase hex SHA|Missing value for --baseline-sha/, JSON.stringify(bad));
  }
});

test("wait-pr-checks at or under the cap and --timeout 0 return no pending outcome", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      for (const timeout of ["0", "2"]) {
        const stdout = makeStream();
        await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", timeout], { stdout, stderr: makeStream(), ...fastDeps(), runChild });
        assert.equal(JSON.parse(stdout.text()).outcome, undefined);
      }
    },
  );
});

test("wait-pr-checks does not fabricate green on a lone zero-registered-checks poll (grace race guard)", async () => {
  // Genuinely check-less head (empty rollup, zero check-runs/statuses): must NOT
  // settle green on the first poll, only after the inherited grace window.
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", []) },
      { match: ["check-runs"], stdout: checkRuns([]) },
      { match: ["/status"], stdout: statuses([]) },
      { match: ["check-suites"], stdout: JSON.stringify({ check_suites: [] }) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const stderr = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "5"], { stdout, stderr, ...fastDeps(), runChild });
      const result = JSON.parse(stdout.text());
      assert.equal(code, 0);
      assert.equal(result.status, "success");
      assert.equal(result.ciStatus, "none");
      assert.equal(result.attempts, 2); // grace: not the first poll — the race guard held
    },
  );
});

test("wait-pr-checks with an output option exits 1 on an unsettled wait", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", ["build"]) },
      { match: ["check-runs"], stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
      { match: ["/status"], stdout: statuses([]) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const stderr = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0", "--fields", "status"], { stdout, stderr, runChild });
      assert.equal(code, 1);
      assert.equal(stdout.text(), "pending\n");
    },
  );
});

// Generic output options are owned by the shared runner and emitResult
// (test/lib/run-read-command-cli.test.mjs, test/loop/jq-output.test.mjs); only the
// command-specific status->exit mapping is distinct here.

test("exitCodeForWaitResult maps status to the documented exit codes", () => {
  assert.equal(exitCodeForWaitResult({ status: "success" }), 0);
  assert.equal(exitCodeForWaitResult({ status: "failure" }), 1);
  assert.equal(exitCodeForWaitResult({ status: "timeout" }), 2);
  assert.equal(exitCodeForWaitResult({ status: "changed" }), 2);
  assert.equal(exitCodeForWaitResult({ status: "pending" }), 2);
  assert.equal(exitCodeForWaitResult({ status: "stuck" }), 2);
});

test("wait-pr-checks parses --timeout/--poll in seconds into ms, with policy-derived defaults", () => {
  const defaults = parseWaitPrChecksCliArgs(["--repo", "owner/repo", "--pr", "7"]);
  assert.equal(defaults.timeoutMs, 1_800_000);
  assert.equal(defaults.pollIntervalMs, 60_000);

  const custom = parseWaitPrChecksCliArgs(["--repo", "owner/repo", "--pr", "7", "--timeout", "0", "--poll", "5"]);
  assert.equal(custom.timeoutMs, 0);
  assert.equal(custom.pollIntervalMs, 5_000);
});

test("wait-pr-checks rejects malformed arguments deterministically", async () => {
  const missingPr = await runNode(["--repo", "owner/repo"]);
  assert.equal(missingPr.code, 1);
  assert.match(JSON.parse(missingPr.stderr).error, /requires both --repo/i);

  const badTimeout = await runNode(["--repo", "owner/repo", "--pr", "7", "--timeout", "-1"]);
  assert.equal(badTimeout.code, 1);
  assert.match(JSON.parse(badTimeout.stderr).error, /--timeout must be a non-negative number/);

  const badPoll = await runNode(["--repo", "owner/repo", "--pr", "7", "--poll", "0"]);
  assert.equal(badPoll.code, 1);
  assert.match(JSON.parse(badPoll.stderr).error, /--poll must be a positive integer/);

  // Plain decimal numbers only: JS-coercible spellings (1e3, hex) are rejected.
  for (const nonCanonical of ["1e3", "0x10", "1."]) {
    const badSpelling = await runNode(["--repo", "owner/repo", "--pr", "7", "--timeout", nonCanonical]);
    assert.equal(badSpelling.code, 1, `--timeout ${nonCanonical} must be rejected`);
    assert.match(JSON.parse(badSpelling.stderr).error, /--timeout must be a non-negative number/);
  }
});

test("wait-pr-checks exits 2 for a check-less head with an unfinished Actions suite", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", []) },
      { match: ["check-runs"], stdout: checkRuns([]) },
      { match: ["/status"], stdout: statuses([]) },
      { match: ["check-suites"], stdout: JSON.stringify({ check_suites: [{ status: "pending", app: { slug: "github-actions" } }] }) },
    ],
    async (runChild) => {
      const stdout = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--timeout", "0"], { stdout, stderr: makeStream(), ...fastDeps(), runChild });
      assert.equal(code, 2);
      assert.equal(JSON.parse(stdout.text()).ciStatus, "pending");
    },
  );
});

test("wait-pr-checks --help prints usage and exits 0", async () => {
  const result = await runNode(["--help"]);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /unfinished GitHub Actions\s+workflow run keeps a check-less head pending/);
  assert.match(result.stdout, /ci\.headsNeverCheckless covers a head whose run never registers/);
  assert.match(result.stdout, /cancel\s+it,\s+then\s+re-run\s+it\.\s+A\s+cancel\s+alone\s+leaves\s+the\s+head\s+check-less,\s+and\s+it\s+then\s+settles\s+success/);
  assert(result.stdout.includes("wait-pr-checks.mjs"));
  assert(result.stdout.includes("--timeout"));
  assert(result.stdout.includes("--poll"));
  assert(result.stdout.includes("A GraphQL limit alone switches the head read to REST"));
  assert(result.stdout.includes("Only when the REST head read also fails does the"));
  // USAGE must match the actual exit-code behavior: argument/gh/runtime errors
  // exit 1 (repo convention, asserted above), exit 2 is not-settled only.
  assert(result.stdout.includes('1  Red (status "failure"), or an argument/gh/runtime error'));
  assert(result.stdout.includes('2  Not settled (status "timeout"/"changed"/"pending"/"stuck")'));
});

// In-process runChild fake: the first `pr view` hits the GraphQL rate limit,
// later calls succeed; `api rate_limit` reports the graphql reset.
function rateLimitedRunChild(resetEpochSeconds, { noChecks = false } = {}) {
  const calls = [];
  let prViews = 0;
  const runChild = async (_command, args) => {
    const argv = args.join(" ");
    calls.push(argv);
    if (argv === "api rate_limit") {
      return { code: 0, stdout: JSON.stringify({ resources: { graphql: { remaining: 0, reset: resetEpochSeconds } } }), stderr: "" };
    }
    if (argv.startsWith("pr view")) {
      prViews += 1;
      if (prViews === 1) return { code: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." };
      return { code: 0, stdout: prView("sha-a", noChecks ? [] : ["build"]), stderr: "" };
    }
    if (argv.includes("check-runs")) {
      return { code: 0, stdout: checkRuns(noChecks ? [] : [{ status: "completed", conclusion: "success", name: "build" }]), stderr: "" };
    }
    if (argv.includes("/status")) return { code: 0, stdout: statuses([]), stderr: "" };
    if (argv.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '{"workflow_runs":[]}', stderr: "" };
    return { code: 97, stdout: "", stderr: `unexpected gh args: ${argv}` };
  };
  return { runChild: useGhBridge(runChild), calls };
}

test("wait-pr-checks waits for the GraphQL reset inside its --timeout budget, heartbeating, then settles success", async () => {
  let clock = 1_000_000_000_000;
  const delays = [];
  const delayImpl = async (ms) => { delays.push(ms); clock += ms; };
  const { runChild, calls } = rateLimitedRunChild(clock / 1000 + 100);
  const stdout = makeStream();
  // The heartbeats go to the process stream, which runMain captures.
  const { code, stderr } = await runMain(entry, ["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "300"], {
    stdout, stderr: makeStream(), env: {}, runChild, ensureOwnershipImpl: async () => ({ ok: true }), delayImpl, now: () => clock,
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout.text()).status, "success");
  assert.equal(calls.filter((c) => c === "api rate_limit").length, 1);
  assert.deepEqual(delays.slice(0, 3), [45_000, 45_000, 10_000]);
  const watchHeartbeats = stderr.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.type === "watch_heartbeat");
  assert.equal(watchHeartbeats.length, 2);
});

test("wait-pr-checks returns RATE_LIMITED with resetAt, without sleeping, when the reset is past the remaining budget", async () => {
  const clock = 1_000_000_000_000;
  const delays = [];
  const reset = clock / 1000 + 120;
  const { runChild } = rateLimitedRunChild(reset);
  const stdout = makeStream();
  const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "60"], {
    stdout, stderr: makeStream(), env: {}, runChild, delayImpl: async (ms) => { delays.push(ms); }, now: () => clock,
  });
  assert.equal(code, 1);
  const result = JSON.parse(stdout.text());
  assert.equal(result.ok, false);
  assert.equal(result.code, "RATE_LIMITED");
  assert.equal(result.resetAt, new Date(reset * 1000).toISOString());
  assert.deepEqual(delays, []);
});

test("wait-pr-checks --jq keeps the RATE_LIMITED envelope on stderr", async () => {
  const clock = 1_000_000_000_000;
  const reset = clock / 1000 + 120;
  const { runChild } = rateLimitedRunChild(reset);
  const stderr = makeStream();
  const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "60", "--jq", ".status"], {
    stdout: makeStream(), stderr, env: {}, runChild, delayImpl: async () => {}, now: () => clock,
  });
  assert.equal(code, 1);
  const envelope = stderr.text().split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.code === "RATE_LIMITED");
  assert.equal(envelope?.ok, false);
  assert.equal(envelope.resetAt, new Date(reset * 1000).toISOString());
});

test("wait-pr-checks refreshes the runner lease while it waits for the GraphQL reset", async () => {
  let clock = 1_000_000_000_000;
  const { runChild } = rateLimitedRunChild(clock / 1000 + 100);
  const leaseCalls = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  let code;
  try {
    code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "300"], {
      stdout: makeStream(), stderr: makeStream(), env: {}, runChild,
      delayImpl: async (ms) => { clock += ms; },
      now: () => clock,
      ensureOwnershipImpl: async (args) => { leaseCalls.push(args); return { ok: true, status: "owner_confirmed" }; },
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(code, 0);
  // Two heartbeats fall inside the 100s reset wait; the retry settles on its first poll.
  assert.equal(leaseCalls.length, 2);
  assert.equal(leaseCalls[0].repo, "owner/repo");
  assert.equal(leaseCalls[0].pr, 7);
  assert.equal(leaseCalls[0].claimIfMissing, true);
  assert.equal(leaseCalls[0].requireExisting, false);
});

test("wait-pr-checks keeps the no-checks grace floor when the reset consumes the whole budget", async () => {
  let clock = 1_000_000_000_000;
  const { runChild } = rateLimitedRunChild(clock / 1000 + 170, { noChecks: true });
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  const stdout = makeStream();
  let code;
  try {
    code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "170"], {
      stdout, stderr: makeStream(), env: {}, runChild, headsNeverCheckless: false,
      delayImpl: async (ms) => { clock += ms; },
      now: () => clock,
      ensureOwnershipImpl: async () => ({ ok: true }),
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  const result = JSON.parse(stdout.text());
  assert.notEqual(result.status, "success");
  assert.equal(result.settled, false);
  assert.equal(code, 2);
});

test("wait-pr-checks returns pending when a 300 s reset is past the 170 s cap of a 300 s budget", async () => {
  let clock = 1_000_000_000_000;
  const { runChild } = rateLimitedRunChild(clock / 1000 + 300, { noChecks: true });
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  const stdout = makeStream();
  let code;
  try {
    code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "300"], {
      stdout, stderr: makeStream(), env: {}, runChild, headsNeverCheckless: false,
      delayImpl: async (ms) => { clock += ms; },
      now: () => clock,
      ensureOwnershipImpl: async () => ({ ok: true }),
    });
  } finally {
    process.stderr.write = originalWrite;
  }
  const result = JSON.parse(stdout.text());
  assert.notEqual(result.status, "success");
  assert.equal(result.settled, false);
  assert.equal(result.outcome, "pending");
  assert.match(result.reissue, /^dev-loops-run --repo-root \S+ scripts\/github\/wait-pr-checks\.mjs --repo owner\/repo --pr 7 .*--timeout \d+$/);
  assert.equal(code, 2);
});

test("wait-pr-checks returns pending with a re-issue, not RATE_LIMITED, when the reset is past the cap but inside the requested budget", async () => {
  let clock = 1_000_000_000_000;
  const start = clock;
  const { runChild } = rateLimitedRunChild(clock / 1000 + 250);
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "600"], {
    stdout, stderr, env: {}, runChild, ensureOwnershipImpl: async () => ({ ok: true }), delayImpl: async (ms) => { clock += ms; }, now: () => clock,
  });
  const result = JSON.parse(stdout.text());
  assert.equal(code, 2);
  assert.equal(result.status, "timeout");
  assert.equal(result.outcome, "pending");
  assert.equal(result.ciStatus, "pending");
  assert.ok("headSha" in result);
  assert.ok(result.rateLimitResetAt);
  // The call slept to its cap before returning, and the re-issue budget shrank by that sleep.
  assert.ok(clock - start >= 170_000, `slept ${clock - start} ms`);
  assert.ok(result.remainingTimeoutSeconds <= 430, `remaining ${result.remainingTimeoutSeconds}`);
  assert.match(result.reissue, /--timeout 4[23]\d$/);
  assert.equal(stderr.text(), "");
  clock = start;
  // A reset beyond the requested budget stays terminal.
  const far = rateLimitedRunChild(clock / 1000 + 900);
  const farOut = makeStream();
  const farCode = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "600"], {
    stdout: farOut, stderr: makeStream(), env: {}, runChild: far.runChild, delayImpl: async () => {}, now: () => clock,
  });
  assert.equal(farCode, 1);
  assert.equal(JSON.parse(farOut.text()).code, "RATE_LIMITED");
});

test("wait-pr-checks --help names the RATE_LIMITED result and its resetAt field", async () => {
  const stdout = makeStream();
  assert.equal(await runCli(["--help"], { stdout }), 0);
  assert(stdout.text().includes("RATE_LIMITED"));
  assert(stdout.text().includes("resetAt"));
});

test("wait-pr-checks accepts --timeout 0 and fractions", () => {
  const base = ["--repo", "owner/repo", "--pr", "7"];
  assert.equal(parseWaitPrChecksCliArgs([...base, "--timeout", "0"]).timeoutMs, 0);
  assert.equal(parseWaitPrChecksCliArgs([...base, "--timeout", "0.1"]).timeoutMs, 100);
  assert.equal(parseWaitPrChecksCliArgs([...base, "--timeout", "90"]).timeoutMs, 90_000);
  assert.equal(parseWaitPrChecksCliArgs([...base, "--timeout", "1.5"]).timeoutMs, 1500);
});

test("wait-pr-checks clamps a poll interval above the cap so a check-less head still settles success", async () => {
  await withPollingGh(
    [
      { match: ["pr", "view"], stdout: prView("sha-a", []) },
      { match: ["check-runs"], stdout: checkRuns([]) },
      { match: ["/status"], stdout: statuses([]) },
      { match: ["check-suites"], stdout: JSON.stringify({ check_suites: [] }) },
    ],
    async (runChild) => {
      let t = 1_000_000;
      const stdout = makeStream();
      const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "200", "--timeout", "600"], {
        stdout, stderr: makeStream(), runChild, ghCommand: "gh", ensureOwnershipImpl: async () => ({ ok: true }), now: () => t, delayImpl: async (ms) => { t += ms; }, headsNeverCheckless: false,
      });
      const result = JSON.parse(stdout.text());
      assert.equal(code, 0);
      assert.equal(result.status, "success");
      assert.ok(t - 1_000_000 <= 170_000 + 10_000, `waited ${t - 1_000_000} ms`);
    },
  );
});

// Secondary limit: GraphQL `pr view` fails `failures` times with `message`, while
// `api rate_limit` shows every primary budget with headroom (or core exhausted).
function secondaryLimitedRunChild({ failures = 1, message = "GraphQL: You have exceeded a secondary rate limit.", messages = [], coreRemaining = 4767, coreReset = 2_000_000_000, limitsReadable = true } = {}) {
  let prViews = 0;
  const runChild = async (_command, args) => {
    const argv = args.join(" ");
    if (argv === "api rate_limit" && !limitsReadable) return { code: 1, stdout: "", stderr: "boom" };
    if (argv === "api rate_limit") {
      return { code: 0, stdout: JSON.stringify({ resources: { graphql: { remaining: 3056, reset: 2_000_000_000 }, core: { remaining: coreRemaining, reset: coreReset } } }), stderr: "" };
    }
    if (argv.startsWith("pr view")) {
      prViews += 1;
      if (prViews <= failures) return { code: 1, stdout: "", stderr: messages[prViews - 1] ?? message };
      return { code: 0, stdout: prView("sha-a", ["build"]), stderr: "" };
    }
    if (argv.includes("check-runs")) return { code: 0, stdout: checkRuns([{ status: "completed", conclusion: "success", name: "build" }]), stderr: "" };
    if (argv.includes("/status")) return { code: 0, stdout: statuses([]), stderr: "" };
    if (argv.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '{"workflow_runs":[]}', stderr: "" };
    return { code: 97, stdout: "", stderr: `unexpected gh args: ${argv}` };
  };
  return useGhBridge(runChild);
}

async function runSecondary(runChild, { timeout = "300", random = () => 0 } = {}) {
  let clock = 1_000_000_000_000;
  const delays = [];
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", timeout], {
    stdout, stderr, env: {}, runChild, random, ensureOwnershipImpl: async () => ({ ok: true }), delayImpl: async (ms) => { delays.push(ms); clock += ms; }, now: () => clock,
  });
  return { code, delays, result: JSON.parse(stdout.text()), stderr: stderr.text() };
}

test("wait-pr-checks backs off on a secondary limit with jitter, retries and settles on the check result", async () => {
  const { code, delays, result } = await runSecondary(secondaryLimitedRunChild(), { random: () => 0 });
  assert.equal(code, 0);
  assert.equal(result.status, "success");
  // 30 s step at the 50 percent jitter floor.
  assert.equal(delays[0], 15_000);
});

test("wait-pr-checks sleeps the retry-after seconds from the error text on a secondary limit", async () => {
  const runChild = secondaryLimitedRunChild({ message: "GraphQL: You have exceeded a secondary rate limit. retry-after: 20" });
  const { code, delays, result } = await runSecondary(runChild);
  assert.equal(code, 0);
  assert.equal(result.status, "success");
  assert.equal(delays[0], 20_000);
});

test("wait-pr-checks returns RATE_LIMITED budget secondary when the backoff cannot fit the timeout", async () => {
  const runChild = secondaryLimitedRunChild({ failures: 99, message: "GraphQL: You have exceeded a secondary rate limit. retry-after: 90" });
  const { code, result, stderr } = await runSecondary(runChild, { timeout: "60" });
  assert.equal(code, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, "RATE_LIMITED");
  assert.equal(result.budget, "secondary");
  assert.ok(!("status" in result));
  assert.match(stderr, /RATE_LIMITED/);
  assert.equal(result.resetAt, new Date(1_000_000_000_000 + 90_000).toISOString());
  assert.match(result.error, /secondary rate limit/);
});

test("wait-pr-checks returns RATE_LIMITED with resetAt null for an absurd retry-after", async () => {
  const runChild = secondaryLimitedRunChild({ failures: 99, message: "GraphQL: You have exceeded a secondary rate limit. retry-after: 99999999999999" });
  const { code, result } = await runSecondary(runChild, { timeout: "60" });
  assert.equal(code, 1);
  assert.equal(result.code, "RATE_LIMITED");
  assert.equal(result.budget, "secondary");
  assert.equal(result.resetAt, null);
});

test("wait-pr-checks keeps the summed secondary backoff within the timeout and ends pending", async () => {
  const { code, delays, result } = await runSecondary(secondaryLimitedRunChild({ failures: 99 }), { timeout: "300", random: () => 0 });
  assert.equal(code, 2);
  assert.equal(result.outcome, "pending");
  assert.ok(delays.reduce((a, b) => a + b, 0) <= 170_000, `waited ${delays.join(",")}`);
});

test("wait-pr-checks keeps the exponential step as the floor when retry-after is 0", async () => {
  const runChild = secondaryLimitedRunChild({ failures: 3, message: "GraphQL: You have exceeded a secondary rate limit. retry-after: 0" });
  const { code, delays } = await runSecondary(runChild, { random: () => 0 });
  assert.equal(code, 0);
  // The heartbeat wait slices each sleep at 45 s, so the third step is 120 s at a 60 s jitter floor, which the 45 s heartbeat slice shows as 45 s first.
  assert.deepEqual(delays.slice(0, 3), [15_000, 30_000, 45_000]);
});

test("wait-pr-checks does not carry a previous retry-after into the next backoff", async () => {
  const runChild = secondaryLimitedRunChild({
    failures: 2,
    messages: ["GraphQL: You have exceeded a secondary rate limit. retry-after: 90", "GraphQL: You have exceeded a secondary rate limit."],
  });
  const { delays } = await runSecondary(runChild, { random: () => 0 });
  assert.deepEqual(delays.slice(0, 3), [45_000, 45_000, 30_000]);
});

test("wait-pr-checks treats an unreadable rate_limit as a secondary limit", async () => {
  const { code, delays, result } = await runSecondary(secondaryLimitedRunChild({ limitsReadable: false }));
  assert.equal(code, 0);
  assert.equal(result.status, "success");
  assert.equal(delays[0], 15_000);
});

test("wait-pr-checks --jq keeps the secondary RATE_LIMITED envelope with budget on stderr", async () => {
  const runChild = secondaryLimitedRunChild({ failures: 99, message: "GraphQL: You have exceeded a secondary rate limit. retry-after: 90" });
  const stdout = makeStream();
  const stderr = makeStream();
  await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "60", "--jq", ".status"], {
    stdout, stderr, env: {}, runChild, ensureOwnershipImpl: async () => ({ ok: true }), delayImpl: async () => {}, now: () => 1_000_000_000_000,
  });
  const envelope = JSON.parse(stderr.text().trim().split("\n")[0]);
  assert.equal(envelope.code, "RATE_LIMITED");
  assert.equal(envelope.budget, "secondary");
});

test("wait-pr-checks returns the pending re-issue for a secondary delay past the cap that fits the requested budget", async () => {
  const runChild = secondaryLimitedRunChild({ failures: 99, message: "GraphQL: You have exceeded a secondary rate limit. retry-after: 200" });
  const { code, result } = await runSecondary(runChild, { timeout: "600" });
  assert.equal(code, 2);
  assert.equal(result.status, "timeout");
  assert.equal(result.outcome, "pending");
  assert.ok(result.reissue);
});

test("wait-pr-checks returns primary_core at once with the core reset", async () => {
  const { code, delays, result } = await runSecondary(secondaryLimitedRunChild({ failures: 99, coreRemaining: 0 }));
  assert.equal(code, 1);
  assert.equal(result.code, "RATE_LIMITED");
  assert.equal(result.budget, "primary_core");
  assert.equal(result.resetAt, new Date(2_000_000_000 * 1000).toISOString());
  assert.equal(delays.length, 0);
});

test("wait-pr-checks returns primary_core with resetAt null for an absurd core reset", async () => {
  const { code, result } = await runSecondary(secondaryLimitedRunChild({ failures: 99, coreRemaining: 0, coreReset: 1e17 }));
  assert.equal(code, 1);
  assert.equal(result.budget, "primary_core");
  assert.equal(result.resetAt, null);
});

test("wait-pr-checks names primary_graphql in the RATE_LIMITED budget", async () => {
  const clock = 1_000_000_000_000;
  const { runChild } = rateLimitedRunChild(clock / 1000 + 900);
  const stdout = makeStream();
  await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "1", "--timeout", "600"], {
    stdout, stderr: makeStream(), env: {}, runChild, delayImpl: async () => {}, now: () => clock,
  });
  assert.equal(JSON.parse(stdout.text()).budget, "primary_graphql");
});

test("wait-pr-checks --help documents the secondary backoff and the budget field", async () => {
  const stdout = makeStream();
  assert.equal(await runCli(["--help"], { stdout }), 0);
  for (const text of ["budget", "primary_core", "secondary", "retry-after", "jitter", "over REST", "fresh backoff"]) assert(stdout.text().includes(text), text);
});

// A pending watch whose poll delay spans one heartbeat; each heartbeat runs the real ownership check as `runId`.
async function pendingWaitAs(runId, cwd, extraArgs) {
  const routes = [
    { stdout: prView("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["build"]) },
    { stdout: checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]) },
    { stdout: statuses([]) },
  ];
  const heartbeats = [];
  await withPollingGh(routes, async (runChild) => {
    let t = 0;
    await runCli(["--repo", "owner/repo", "--pr", "7", "--poll", "60", "--timeout", "100", ...extraArgs], {
      stdout: makeStream(), stderr: makeStream(), runChild, ghCommand: "gh", now: () => t, delayImpl: async (ms) => { t += ms; }, headsNeverCheckless: false,
      ensureOwnershipImpl: async (args) => { const r = await ensureAsyncRunnerOwnership({ ...args, cwd, env: { DEVLOOPS_RUN_ID: runId } }); heartbeats.push(r); return r; },
    });
  });
  return heartbeats;
}
const assertAs = (runId, cwd, claimIfMissing = false) => ensureAsyncRunnerOwnership({ repo: "owner/repo", pr: 7, cwd, env: { DEVLOOPS_RUN_ID: runId }, claimIfMissing });

test("Pi and Codex shape: a fixer wait claims the PR and blocks its conductor, --no-claim leaves it unclaimed, and the worker handoff recovers", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dev-loops-wait-claim-"));
  try {
    await pendingWaitAs("fixer-1", cwd, []);
    const blocked = await assertAs("conductor-1", cwd);
    assert.equal(blocked.error, "ownership_lost");
    assert.match(blocked.message, /resume that worker to run pr-runner-coordination\.mjs handoff --repo owner\/repo --pr 7/);
    const handoff = await handoffRunnerOwnership({ repo: "owner/repo", pr: 7, runId: "fixer-1", env: { DEVLOOPS_RUN_ID: "fixer-1" }, cwd });
    assert.equal(handoff.status, "handoff_recorded");
    assert.equal((await assertAs("conductor-1", cwd, true)).status, "claimed_new");
    // A poll delay of one chunk has no heartbeat, so the call renews the claim once after it.
    const short = await mkdtemp(path.join(cwd, "short-poll-"));
    assert.deepEqual((await pendingWaitAs("fixer-1", short, ["--poll", "30"])).map((r) => r.status), ["claimed_new"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  const clean = await mkdtemp(path.join(os.tmpdir(), "dev-loops-wait-claim-"));
  try {
    const heartbeats = await pendingWaitAs("fixer-1", clean, ["--no-claim"]);
    assert.ok(heartbeats.length > 0 && heartbeats.every((r) => r.status === "no_owner_record"));
    assert.equal((await assertAs("conductor-1", clean)).status, "no_owner_record");
  } finally {
    await rm(clean, { recursive: true, force: true });
  }
});

test("Claude Code shape: --no-claim refreshes the claim of the shared lane run id and leaves a foreign claim alone", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dev-loops-wait-claim-"));
  try {
    const claim = await assertAs("lane", cwd, true);
    const heartbeats = await pendingWaitAs("lane", cwd, ["--no-claim"]);
    assert.ok(heartbeats.length > 0);
    for (const r of heartbeats) assert.equal(r.status, "owner_confirmed");
    // owner_confirmed also comes back from a read-only check, so the written heartbeat entry in the state file proves the refresh.
    assert.ok(Date.parse(heartbeats.at(-1).activeRun.updatedAt) >= Date.parse(claim.activeRun.updatedAt));
    const { state } = await loadRunnerCoordinationState({ repo: "owner/repo", pr: 7, cwd, filePath: claim.filePath });
    assert.ok(state.history.some((e) => e.type === "heartbeat" && e.runId === "lane"));
    const foreign = await pendingWaitAs("fixer-1", cwd, ["--no-claim"]);
    assert.ok(foreign.length > 0);
    assert.ok(foreign.every((r) => r.error === "ownership_lost"));
    assert.equal((await assertAs("lane", cwd)).status, "owner_confirmed");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

for (const [watcher, main, script] of [["watch-ci", probeEntry, "probe-ci-status"], ["wait-pr-checks", entry, "wait-pr-checks"]]) {
  // The second head read is the first poll. It hits the limit; `headAfter` is the head once the reset passed.
  const limitedWait = async (headAfter) => {
    let clock = 1_000_000_000_000;
    let views = 0;
    const slept = [];
    const runChild = useGhBridge(async (_command, args) => {
      const argv = args.join(" ");
      const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
      if (argv === "api rate_limit") return ok(JSON.stringify({ resources: { graphql: { remaining: 0, reset: clock / 1000 + 100 } } }));
      if (argv.includes("/actions/runs?head_sha=")) return ok('{"workflow_runs":[]}');
      if (argv.startsWith("pr view")) {
        views += 1;
        if (views === 2) return { code: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." };
        if (argv.includes("statusCheckRollup")) return ok(prView(views === 1 ? "sha-a" : headAfter, ["build"]));
      }
      if (argv.includes("check-runs")) return ok(checkRuns([{ status: "completed", conclusion: "success", name: "build" }]));
      if (argv.includes("/status")) return ok(statuses([]));
      // The REST head read of the limited poll is refused too, so the wait sits out the reset.
      return { code: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." };
    });
    const { code, stdout } = await runMain(main, ["--repo", "owner/repo", "--pr", "7", "--timeout", "150"], {
      env: {}, runChild, headsNeverCheckless: false, now: () => clock, delayImpl: async (ms) => { slept.push(ms); clock += ms; }, ensureOwnershipImpl: async () => ({ ok: true }),
    });
    return { code, result: JSON.parse(stdout), slept: slept.reduce((sum, ms) => sum + ms, 0) };
  };

  test(`${watcher} goes on after a rate limit`, async () => {
    const { result, slept } = await limitedWait("sha-a");
    assert.equal(result.status, "success");
    assert.equal(slept, 100_000);
  });

  test(`${watcher} ends with the new head and the next command when the head moved during a rate limit`, async () => {
    const { code, result } = await limitedWait("sha-b");
    assert.equal(code, watcher === "watch-ci" ? 0 : 2);
    assert.equal(result.settled, false);
    assert.equal(result.status, "changed");
    assert.equal(result.headSha, "sha-b");
    assert.match(result.recovery, new RegExp(`^dev-loops-run --repo-root \\S+ scripts/github/${script}\\.mjs --repo owner/repo --pr 7 --timeout 150$`));
  });

  test(`${watcher} of an owner with an expired claim stops with the claim command, and runs after it`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "dev-loops-wait-expired-"));
    const previous = process.cwd();
    try {
      process.chdir(cwd);
      const claim = await claimRunnerOwnership({ repo: "owner/repo", pr: 7, runId: "lane", cwd, now: "2020-01-01T00:00:00.000Z" });
      const runChild = useGhBridge(async (_command, args) => {
        const argv = args.join(" ");
        const stdout = argv.startsWith("pr view") ? prView("sha-a", ["build"]) : argv.includes("/actions/runs?head_sha=") ? '{"workflow_runs":[]}' : argv.includes("check-runs") ? checkRuns([{ status: "completed", conclusion: "success", name: "build" }]) : statuses([]);
        return { code: 0, stdout, stderr: "" };
      });
      const wait = () => runMain(main, ["--repo", "owner/repo", "--pr", "7", "--timeout", "60"], { env: { DEVLOOPS_RUN_ID: "lane" }, runChild, headsNeverCheckless: false });
      const before = await readFile(claim.filePath, "utf8");
      const stopped = await wait();
      assert.equal(stopped.code, 1);
      assert.match(stopped.stderr, /expired/);
      assert.equal(await readFile(claim.filePath, "utf8"), before);
      // The printed command, run as printed, then a restarted wait on the same head.
      const recovery = JSON.parse(stopped.stderr.trim()).recovery;
      const ran = spawnSync(recovery.replace(/^dev-loops-run/, () => launcher), { shell: true, encoding: "utf8", timeout: 30_000 });
      assert.equal(JSON.parse(ran.stdout).status, "refreshed", ran.stderr);
      const claimed = await readFile(claim.filePath, "utf8");
      for (const restarted of [await wait(), await wait()]) assert.equal(JSON.parse(restarted.stdout).status, "success");
      assert.equal(await readFile(claim.filePath, "utf8"), claimed);
    } finally {
      process.chdir(previous);
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

// A lane with a claim that expired by age, and a head whose one check has `status`.
async function withExpiredClaim(status, fn) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dev-loops-wait-expired-"));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    const claim = await claimRunnerOwnership({ repo: "owner/repo", pr: 7, runId: "lane", cwd, now: "2020-01-01T00:00:00.000Z" });
    const runChild = useGhBridge(async (_command, args) => {
      const argv = args.join(" ");
      const stdout = argv.startsWith("pr view") ? prView("sha-a", ["build"]) : argv.includes("/actions/runs?head_sha=") ? '{"workflow_runs":[]}' : argv.includes("check-runs") ? checkRuns([{ status, conclusion: status === "completed" ? "success" : null, name: "build" }]) : statuses([]);
      return { code: 0, stdout, stderr: "" };
    });
    await fn({ cwd, claim, runChild, env: { DEVLOOPS_RUN_ID: "lane" } });
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
}

test("a wait without ownership writes no claim and does not stop on an expired one", async () => {
  await withExpiredClaim("in_progress", async ({ claim, runChild, env }) => {
    const wait = async () => {
      let clock = 0;
      return watchCiStatus({ repo: "owner/repo", pr: 7, timeoutMs: 100_000, pollIntervalMs: 60_000 }, { env, runChild, now: () => clock, delayImpl: async (ms) => { clock += ms; }, headsNeverCheckless: false });
    };
    const before = await readFile(claim.filePath, "utf8");
    assert.equal((await wait()).status, "timeout");
    assert.equal(await readFile(claim.filePath, "utf8"), before);
    await rm(claim.filePath);
    assert.equal((await wait()).status, "timeout");
    await assert.rejects(readFile(claim.filePath, "utf8"), { code: "ENOENT" });
  });
});

test("wait-pr-checks --no-claim of an expired claim runs the wait", async () => {
  await withExpiredClaim("completed", async ({ runChild, env }) => {
    const { code, stdout } = await runMain(entry, ["--repo", "owner/repo", "--pr", "7", "--timeout", "60", "--no-claim"], { env, runChild, headsNeverCheckless: false });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).status, "success");
  });
});

test("wait-pr-checks with an unreadable claim file stops and names the file and the claim command", async () => {
  await withExpiredClaim("completed", async ({ claim, runChild, env }) => {
    await writeFile(claim.filePath, "{");
    const { code, stderr } = await runMain(entry, ["--repo", "owner/repo", "--pr", "7", "--timeout", "60"], { env, runChild, headsNeverCheckless: false });
    assert.equal(code, 1);
    const { recovery } = JSON.parse(stderr.trim());
    assert.match(recovery, /^Inspect or remove \S+, then run: dev-loops-run --repo-root \S+ scripts\/loop\/pr-runner-coordination\.mjs claim /);
    assert.ok(recovery.includes(path.basename(claim.filePath)), recovery);
  });
});

test("wait-pr-checks --help names --no-claim and the worker handoff recovery", async () => {
  const stdout = makeStream();
  assert.equal(await runCli(["--help"], { stdout }), 0);
  for (const text of ["--no-claim", "pr-runner-coordination.mjs handoff"]) assert(stdout.text().includes(text), text);
});
