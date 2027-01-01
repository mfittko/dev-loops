import assert from "node:assert/strict";
import { test } from "bun:test";

import { createGitHubClient } from "@dev-loops/core/github/rest-reads";
import { parseReconcileCliArgs, reconcileGateEvidenceStatus } from "../../scripts/github/reconcile-gate-evidence-status.mts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../_github-fake.mjs";

test("parseReconcileCliArgs: an invalid --repo is a usage error (exit 1 envelope), not the invalid-jq exit", () => {
  // Copilot review: parseRepoSlug throws a plain Error; it must be re-wrapped in
  // the usage envelope so main() exits 1 (usage), not 2 (reserved for --jq).
  assert.throws(
    () => parseReconcileCliArgs(["--repo", "not-a-valid-slug", "--pr", "1"]),
    (err) => err && typeof err.usage === "string" && /Invalid --repo/.test(err.message),
  );
});

const HEAD = "d5642cf";
const RUN_URL = "https://github.com/o/r/actions/runs/701";

const STATUS_ROUTE = `GET /repos/mfittko/dev-loops/commits/${HEAD}/status`;
const RERUN_ROUTE = "POST /repos/mfittko/dev-loops/actions/runs/701/rerun";

// The commit-status read answers the given gate-evidence status, and the fake records each request.
async function fakeGitHub({ statusState, routes = {} }) {
  const statuses = statusState === "none" ? [] : [{ context: "gate-evidence", state: statusState, target_url: RUN_URL }];
  const fake = fakeGitHubFetch({
    [STATUS_ROUTE]: { state: statusState, statuses, total_count: statuses.length },
    [RERUN_ROUTE]: githubAnswer({}, 201),
    "POST /graphql": { data: { repository: { pullRequest: { baseRefName: "main" } } } },
    ...routes,
  });
  const client = await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: fake.fetch });
  return { client, reruns: () => fake.requests.filter((request) => request.startsWith("POST /repos/")) };
}

// The detector is stubbed, so no child runs; the write guard reads this runner as a stub.
const noChild = async (command, args) => {
  throw new Error(`Unexpected child: ${command} ${args.join(" ")}`);
};

async function reconcile(statusState, evidenceState, options = {}) {
  const github = await fakeGitHub({ statusState });
  const result = await reconcileGateEvidenceStatus(
    { repo: "mfittko/dev-loops", pr: 1934, ...options },
    { client: github.client, runChild: noChild, detectEvidence: detectStub(evidenceState) },
  );
  return { result, reruns: github.reruns() };
}

const detectStub = (evidenceState) => async () => ({ evidenceState, currentHeadSha: HEAD });

test("reconcile: re-fires the stuck run when the verdict IS posted but the status is failure (issue #1935 — no manual rerun)", async () => {
  // The push-before-verdict race: evidence satisfied for the current head, but
  // the required status is still `failure` (a cancelled/raced verdict-post
  // re-fire). Reconcile must re-fire the run so it flips to success.
  const { result, reruns } = await reconcile("failure", "satisfied");

  assert.equal(result.ok, true);
  assert.equal(result.evidenceState, "satisfied");
  assert.equal(result.statusState, "failure");
  assert.equal(result.action, "refire");
  assert.equal(result.refired, true);
  assert.deepEqual(reruns, [RERUN_ROUTE]);
});

test("reconcile: a re-fire whose answer is an error of the server is sent once and names the run to read", async () => {
  const github = await fakeGitHub({ statusState: "failure", routes: { [RERUN_ROUTE]: githubAnswer({ message: "Server Error" }, 502) } });
  await assert.rejects(
    reconcileGateEvidenceStatus(
      { repo: "mfittko/dev-loops", pr: 1934 },
      { client: github.client, runChild: noChild, detectEvidence: detectStub("satisfied") },
    ),
    (error) => error.writeReason === "unknown" && /Read CI run 701 of mfittko\/dev-loops/.test(error.recovery),
  );
  assert.deepEqual(github.reruns(), [RERUN_ROUTE]);
});

test("reconcile: a failed status read keeps the code and the recovery of the client error", async () => {
  const usedUp = new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "0" } });
  const github = await fakeGitHub({ statusState: "failure", routes: { [STATUS_ROUTE]: usedUp } });
  await assert.rejects(
    reconcileGateEvidenceStatus(
      { repo: "mfittko/dev-loops", pr: 1934 },
      { client: github.client, runChild: noChild, detectEvidence: detectStub("satisfied") },
    ),
    (error) => error.code === "RATE_LIMITED" && /again after/.test(error.recovery) && error.message.startsWith(`Failed to read commit status for ${HEAD}: `),
  );
});

test("reconcile: fail-closed — never re-fires when the verdict is genuinely missing (AC #3)", async () => {
  const { result, reruns } = await reconcile("failure", "not_established");

  assert.equal(result.action, "none");
  assert.equal(result.reason, "evidence-not-satisfied-fail-closed");
  assert.equal(result.refired, false);
  assert.deepEqual(reruns, [], "must NOT re-fire when evidence is not satisfied");
});

test("reconcile: no-op when the status is already success", async () => {
  const { result, reruns } = await reconcile("success", "satisfied");

  assert.equal(result.action, "none");
  assert.equal(result.reason, "already-success");
  assert.deepEqual(reruns, []);
});

test("reconcile: --dry-run reports the refire decision without re-firing", async () => {
  const { result, reruns } = await reconcile("failure", "satisfied", { dryRun: true });

  assert.equal(result.action, "refire");
  assert.equal(result.refired, false);
  assert.equal(result.dryRun, true);
  assert.deepEqual(reruns, [], "dry-run must NOT re-fire");
});

test("reconcile: no-op with reason no-run-to-refire when no gate-evidence status exists (fail-safe path, AC #3)", async () => {
  // Evidence satisfied but the current head carries no gate-evidence status at
  // all (statusState 'none', no run id): there is nothing to re-fire, so the
  // reconcile leaves it to the native path and re-fires nothing.
  const { result, reruns } = await reconcile("none", "satisfied");

  assert.equal(result.action, "none");
  assert.equal(result.reason, "no-run-to-refire");
  assert.equal(result.statusState, "none");
  assert.equal(result.refired, false);
  assert.deepEqual(reruns, []);
});

test("reconcile: the REAL default detectEvidence reads evidenceState from stderr on a not-satisfied head → fail-closed action none (issue #1935, no throw)", async () => {
  // The detector writes its JSON result (with evidenceState) to STDOUT when
  // satisfied but to STDERR (empty stdout, exit 1) when NOT satisfied. This
  // drives the real default detectEvidence — NOT the stub — so the stdout/stderr
  // fallback is exercised end-to-end: a genuinely-missing verdict must return
  // action:none, never throw.
  const github = await fakeGitHub({ statusState: "failure" });
  const fetchCalls = [];
  const detectorStderrPayload = JSON.stringify({
    ok: false,
    error: "Pre-merge gate evidence check failed: no clean current-head pre_approval_gate verdict",
    currentHeadSha: "d5642cf",
    evidenceState: "not_established",
  });
  const runChild = async (command, args, ...rest) => {
    // Default detectEvidence spawns `node detect-checkpoint-evidence.mjs ...`.
    if (args.some((a) => String(a).includes("detect-checkpoint-evidence.mts"))) {
      return { code: 1, stdout: "", stderr: `${detectorStderrPayload}\n` };
    }
    if (command === "git" && args[0] === "fetch") {
      fetchCalls.push([command, args, ...rest]);
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected invocation: ${command} ${args.join(" ")}`);
  };

  const savedGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = "/elsewhere/.git";
  let result;
  try {
    result = await reconcileGateEvidenceStatus({ repo: "mfittko/dev-loops", pr: 1934 }, { client: github.client, runChild });
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
  }

  // The base ref is refreshed before the detector derives a patch-id from it.
  assert.equal(fetchCalls.length, 1);
  const [, fetchArgs, env, stdinText, options] = fetchCalls[0];
  assert.match(fetchArgs.at(-2), /^\+refs\/heads\/.+:refs\/remotes\/origin\/.+$/);
  // The PR head is fetched too: the detector fails closed on a head commit that is not local.
  assert.equal(fetchArgs.at(-1), "refs/pull/1934/head");
  // runChild(command, args, env, stdinText, options): the timeout is the fifth argument.
  assert.ok(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].every((key) => env[key] === undefined), "the fetch drops the git directory overrides");
  assert.equal(stdinText, undefined);
  assert.deepEqual(options, { timeoutMs: 120_000 });
  assert.equal(result.evidenceState, "not_established");
  assert.equal(result.action, "none");
  assert.equal(result.reason, "evidence-not-satisfied-fail-closed");
  assert.equal(result.refired, false);
  assert.deepEqual(github.reruns(), [], "a genuinely-missing verdict must NEVER re-fire");
});

test("reconcileGateEvidenceStatus: a detector trust-config refusal (exit 3) surfaces its state and remedy", async () => {
  const refusal = JSON.stringify({ ok: false, error: "comment trust config: default_branch_unresolved: origin/HEAD is unset; run: git remote set-head origin --auto", state: "default_branch_unresolved" });
  const runChild = async () => ({ code: 3, stdout: "", stderr: `${refusal}\n` });
  const github = await fakeGitHub({ statusState: "failure" });
  await assert.rejects(
    reconcileGateEvidenceStatus({ repo: "mfittko/dev-loops", pr: 1934 }, { client: github.client, runChild }),
    (err) => /default_branch_unresolved/.test(err.message) && /git remote set-head origin --auto/.test(err.message),
  );
});
