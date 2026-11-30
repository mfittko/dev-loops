import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { afterAll, beforeAll, describe, it, mock, test } from "bun:test";
import { captureStream, makeGhMock as makeGhMockRaw, runNode as runNodeHelper, trustGhEntries, writeGhStub as writeGhStubHelper } from "../_helpers.mjs";

// Gate-formatted fixture comments need a maintainer identity (ADR 0248).
const makeGhMock = (entries, options) => makeGhMockRaw(trustGhEntries(entries), options);
import { checkForCopilotComments, isCopilotReviewObservableViaGraphql, parseRequestCliArgs, performCopilotReviewRequest, runCli } from "../../scripts/github/request-copilot-review.mjs";
import { formatCliError } from "../../scripts/_core-helpers.mjs";
import { writeSuppressionMarker } from "../../scripts/loop/_post-convergence-review-suppression.mjs";
import { pullReceiptPath, workOrderDigest } from "../../scripts/github/_work-order-protocol.mjs";
import { sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";

const scriptPath = path.resolve("scripts/github/request-copilot-review.mjs");

const GH_ENTRIES = Symbol("request-copilot-review gh entries");

// Config-hermeticity (issue #2055): these tests assert cap=2 round behavior.
// Resolve the round cap from a fixture repoRoot pinning refinement.maxCopilotRounds: 2
// instead of the ambient .devloops (the fixture owns its cap for
// test isolation). Assertions are
// unchanged; the suite simply owns its cap instead of inheriting the shipped one.
// The fixture also pins the strict Copilot convergence mode
// (refinement.requireCopilotConvergenceAtLatestHead: true), the behavior these
// tests were written against. convergedOnceFixtureRepoRoot pins the default
// converged-once mode for the tests that cover it.
let capFixtureRepoRoot = null;
let convergedOnceFixtureRepoRoot = null;
beforeAll(async () => {
  capFixtureRepoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-cap-fixture-"));
  await writeFile(path.join(capFixtureRepoRoot, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 2\n  requireCopilotConvergenceAtLatestHead: true\n", "utf8");
  convergedOnceFixtureRepoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-converged-once-fixture-"));
  await writeFile(path.join(convergedOnceFixtureRepoRoot, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 2\n", "utf8");
});
afterAll(async () => {
  if (capFixtureRepoRoot) await rm(capFixtureRepoRoot, { recursive: true, force: true });
  if (convergedOnceFixtureRepoRoot) await rm(convergedOnceFixtureRepoRoot, { recursive: true, force: true });
});

async function runNode(args = [], options = {}) {
  if (args.includes("--help") || args.includes("-h")) {
    return runNodeHelper(scriptPath, args, options);
  }
  const stdout = captureStream();
  const stderr = captureStream();
  const env = options.env ?? process.env;
  const { runChild } = makeGhMock(env[GH_ENTRIES] ?? [], { repeatLastOnOverflow: true });
  let code = 0;
  try {
    await runCli(args, {
      stdout,
      stderr,
      env,
      runChild,
      delayImpl: unexpectedDelay,
      repoRoot: options.cwd ?? capFixtureRepoRoot,
      setExitCode: (value) => { code = value; },
    });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    code = 1;
  }
  return { code, stdout: stdout.get(), stderr: stderr.get() };
}

// The draft-gate round reset reads BOTH surfaces a verdict can live on: the
// issue-comment stream first, then the PR review stream (the round's single
// visible surface). Every at-cap stub sequence answers the second read too.
const EMPTY_REVIEW_STREAM_ENTRY = {
  assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
  stdout: "[[]]\n",
};

// Full gh argv for owner/repo#17's verification/request calls, reused by the
// retry-window tests below to pin the exact gh call sequence (not just the
// delay schedule) — including that the requested_reviewers POST is issued
// exactly once. The request is the REST requested_reviewers endpoint with the
// app-style `copilot-pull-request-reviewer[bot]` login (#1918), not the
// silently-no-opping `gh pr edit --add-reviewer @copilot`.
const REQUESTED_REVIEWERS_ARGS = ["api", "repos/owner/repo/pulls/17/requested_reviewers"];
const PR_VIEW_ARGS = ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"];
const REQUEST_COPILOT_ARGS = ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"];
// The GraphQL cross-check queried once (#1980) whenever the first post-request
// verification read succeeds but observes nothing (never on a throwing read —
// see request-copilot-review.mjs). Matched by prefix, like the other
// `["api", "graphql"]` stubs already used in this suite.
const GRAPHQL_ARGS = ["api", "graphql"];
const GRAPHQL_NOT_OBSERVED_ENTRY = {
  assertArgs: GRAPHQL_ARGS,
  stdout: '{"data":{"repository":{"pullRequest":{"reviewRequests":{"nodes":[]},"reviews":{"nodes":[]}}}}}\n',
};
// Normalizes a full GraphQL call's args down to the short GRAPHQL_ARGS marker
// for calls.map(...) call-sequence assertions — the query field is a large
// constant not worth duplicating verbatim in every test; every other call's
// args pass through unchanged.
const asGraphqlMarker = (args) => (args[0] === "api" && args[1] === "graphql" ? GRAPHQL_ARGS : args);
// A recorded gh call is the Copilot review REQUEST when it POSTs to the
// requested_reviewers endpoint (distinguishing it from the plain GET reads that
// share the same path).
const isCopilotRequestCall = (call) =>
  call.args[0] === "api"
  && call.args.includes("-X")
  && call.args.includes("POST")
  && call.args.some((arg) => typeof arg === "string" && arg.includes("requested_reviewers"));

// In-process run: replay the same gh entries via makeGhMock and call the exported
// entry fn directly, so the CLI logic runs without a node subprocess per gh call.
// GH_SEQUENCE_PATH is set by default to preserve the production skip of the
// copilot-comment check (the CLI treats it as the "under stub harness" signal);
// pass `env: {}` to exercise that check end to end. Config is loaded from the
// worktree cwd, matching the no-cwd spawn tests.
// Fail-fast default: every non-race test proves it never enters the
// verification retry window (zero delays consumed). A test that needs the
// retry window supplies its own recording delayImpl (see the six race tests
// below); anything else that starts sleeping here is a regression pushing a
// case onto the retry path, so throw instead of silently waiting ~30s.
async function unexpectedDelay(ms) {
  throw new Error(`runInProcess: unexpected delay(${ms}ms) — this test path must not enter the verification retry loop`);
}

async function runInProcess(args, entries, { env = { GH_SEQUENCE_PATH: "1" }, delayImpl = unexpectedDelay, repoRoot = capFixtureRepoRoot, checkpointDir } = {}) {
  const { runChild, calls } = makeGhMock(entries, { repeatLastOnOverflow: true });
  const options = parseRequestCliArgs(args);
  try {
    const result = await performCopilotReviewRequest(options, { env, ghCommand: "gh", runChild, delayImpl, repoRoot, checkpointDir });
    return { result, calls };
  } catch (error) {
    // Attach the recorded gh calls to a rejection too, so a test asserting
    // via `assert.rejects` can still pin the exact gh call sequence that led
    // to the failure (not just the delay schedule).
    error.calls = calls;
    throw error;
  }
}

async function writeGhStub(tempDir, entries) {
  const { env } = await writeGhStubHelper(tempDir, entries, { repeatLastOnOverflow: true });
  env[GH_ENTRIES] = entries;
  return env;
}

// request-copilot-review.mjs treats env.GH_SEQUENCE_PATH as a "running under the
// stub harness — skip the copilot-comment check" test-mode signal, which shares
// its name with the gh-stub harness's own sequence-file pointer, so the two
// roles collide. Rename the stub's internal pointer so a test can exercise the
// actual copilot-comment-check path end to end while still reusing the shared
// stub-script generator.
async function writeGhStubWithCommentCheck(tempDir, entries) {
  const { env, ghPath } = await writeGhStubHelper(tempDir, entries, { repeatLastOnOverflow: true });
  const script = await readFile(ghPath, "utf8");
  await writeFile(ghPath, script.replaceAll("process.env.GH_SEQUENCE_PATH", "process.env.TEST_GH_SEQUENCE_PATH"), "utf8");
  const { GH_SEQUENCE_PATH: sequencePath, ...rest } = env;
  const result = { ...rest, TEST_GH_SEQUENCE_PATH: sequencePath };
  result[GH_ENTRIES] = entries;
  return result;
}

test("request-copilot-review requests Copilot deterministically and verifies via requested_reviewers", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review issues the REST requested_reviewers POST with the [bot] login and never `pr edit --add-reviewer` (#1918)", async () => {
  // Root-cause regression: `gh pr edit --add-reviewer @copilot` returns success
  // but registers no reviewer on a bot-reviewer repo (silent no-op). The request
  // MUST go through the REST requested_reviewers endpoint with the app-style
  // `copilot-pull-request-reviewer[bot]` login, issued exactly once.
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
      { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n' },
      { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    ]);

  assert.equal(result.status, "requested");
  // Exactly one request, and it is the REST POST — not `pr edit`.
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
  assert.equal(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit"), false);
  const requestCall = calls.find(isCopilotRequestCall);
  assert.ok(requestCall.args.includes("reviewers[]=copilot-pull-request-reviewer[bot]"));
});

test("request-copilot-review does not count a copilot-x requested reviewer as requested", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"copilot-x"}],"teams":[]}\n' },
      { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
      { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n' },
      { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    ]);

  assert.equal(result.status, "requested");
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
});

test("request-copilot-review recognizes Copilot under the requested reviewer login returned by GitHub", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "already-requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review reports already-requested without mutating PR state again", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[{"id":"r-1","author":{"login":"copilot-pull-request-reviewer[bot]"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "already-requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review loads the config once per request", async () => {
  // Counts reads of the fixture .devloops file; one config load is the baseline.
  const devloopsPath = path.join(capFixtureRepoRoot, ".devloops");
  const real = fsp.readFile;
  let reads = 0;
  mock.module("node:fs/promises", () => ({ ...fsp, default: fsp, readFile: (...args) => { if (String(args[0]) === devloopsPath) reads += 1; return real(...args); } }));
  let perLoad;
  try {
    await loadDevLoopConfigStrict({ repoRoot: capFixtureRepoRoot });
    perLoad = reads;
    reads = 0;
    await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { stdout: '{"users":[],"teams":[]}\n' },
      { stdout: '{"isDraft":false,"state":"OPEN","number":17,"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"}}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n' },
      { stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
    ]);
  } finally {
    mock.module("node:fs/promises", () => ({ ...fsp, default: fsp, readFile: real }));
  }
  assert.ok(perLoad > 0);
  assert.equal(reads, perLoad);
});

test("request-copilot-review suppresses same-head clean re-request by default", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"isDraft":false,"state":"OPEN","number":17,"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"}}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "suppressed_same_head_clean",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      sameHeadCleanConverged: true,
      detail: "Current head already has a clean submitted Copilot review; same-head clean-convergence suppression is always enforced.",
    });
  // 3 gh calls: preflight requested_reviewers + expanded PR view, then only review threads for clean-convergence proof.
  assert.equal(calls.length, 3);
});

test("request-copilot-review does NOT suppress when Copilot's current-head body still signals changes (issue 2228 deadlock)", async () => {
  // Regression: a submitted COMMENTED review on the current head whose BODY
  // still carries the "🟡 changes recommended" marker, with all inline threads
  // resolved. gate-coordination reads that body as unresolved feedback, so a
  // fresh Copilot review is needed to clear it. Before the fix, request-copilot-review
  // ignored the body signal, computed sameHeadCleanConverged=true, and suppressed
  // the re-request — deadlocking the two helpers. The body finding must now flow
  // into the convergence snapshot so suppression lifts and the re-request proceeds.
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"isDraft":false,"state":"OPEN","number":17,"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"},"body":"### 🟡 Changes recommended\\n\\nCritical gaps remain."}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        // The body-feedback read of the PR's issue comments.
        stdout: "\n",
      },
      {
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n',
      },
      {
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"},"body":"### 🟡 Changes recommended"}]}\n',
      },
    ]);

  // The stale advisory body lifts suppression: it must NOT report same-head clean.
  assert.notEqual(result.status, "suppressed_same_head_clean");
  assert.equal(result.ok, true);
  // It proceeds to actually re-request Copilot (the "given path"), consuming a round.
  assert.ok(calls.some((c) => c.args.includes("reviewers[]=copilot-pull-request-reviewer[bot]")));
});

test("request-copilot-review re-requests after one current-head Copilot error review (ADR 0114)", async () => {
  const errorReview = '{"id":"r-err","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"},"submittedAt":"2026-09-27T20:23:16Z","body":"Copilot encountered an error and was unable to review this pull request."}';
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { stdout: '{"users":[],"teams":[]}\n' },
      { stdout: `{"isDraft":false,"state":"OPEN","number":17,"headRefOid":"newsha","reviews":[${errorReview}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n` },
      { stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n' },
      { stdout: `{"headRefOid":"newsha","reviews":[${errorReview}]}\n` },
    ]);

  assert.equal(result.status, "requested");
  assert.notEqual(result.status, "suppressed_same_head_clean");
  assert.ok(calls.some((c) => c.args.includes("reviewers[]=copilot-pull-request-reviewer[bot]")));
});

const lingeringErrorReview = '{"id":"r-err","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"},"submittedAt":"2026-09-27T20:23:16Z","body":"Copilot encountered an error and was unable to review this pull request."}';
const lingeringRequestEntries = (requestedAt) => [
  { stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n' },
  { stdout: `{"isDraft":false,"state":"OPEN","number":17,"headRefOid":"newsha","reviews":[${lingeringErrorReview}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n` },
  { stdout: `{"login":"copilot-pull-request-reviewer[bot]","created_at":"${requestedAt}"}\n`, assertArgContains: ["/timeline"] },
  { stdout: '{"requested_reviewers":[]}\n', assertArgContains: ["DELETE"] },
  { stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n', assertArgContains: ["POST"] },
  { stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n' },
  { stdout: `{"headRefOid":"newsha","reviews":[${lingeringErrorReview}]}\n` },
];

test("request-copilot-review re-requests when the request lingers after a current-head Copilot error review (ADR 0114)", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], lingeringRequestEntries("2026-09-27T20:00:00Z"));

  assert.equal(result.status, "requested");
  // The lingering entry is withdrawn before the re-request POST, so the POST
  // registers a fresh review_requested event instead of a no-op.
  const deleteIndex = calls.findIndex((c) => c.args.includes("DELETE"));
  const postIndex = calls.findIndex((c) => c.args.includes("POST"));
  assert.ok(deleteIndex >= 0 && postIndex > deleteIndex);
});

test("request-copilot-review throws before the re-request POST when withdrawing the lingering request fails", async () => {
  const entries = lingeringRequestEntries("2026-09-27T20:00:00Z");
  entries[3] = { exitCode: 1, stderr: "delete denied\n", assertArgContains: ["DELETE"] };
  await assert.rejects(
    () => runInProcess(["--repo", "owner/repo", "--pr", "17"], entries),
    (error) => {
      assert.match(error.message, /delete denied/);
      assert.ok(error.calls.some((c) => c.args.includes("DELETE")));
      assert.ok(!error.calls.some((c) => c.args.includes("POST")));
      return true;
    },
  );
});

test("request-copilot-review keeps already-requested when the request is newer than the error review", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], lingeringRequestEntries("2026-09-27T21:00:00Z"));

  assert.equal(result.status, "already-requested");
  assert.ok(!calls.some((c) => c.args.includes("reviewers[]=copilot-pull-request-reviewer[bot]")));
  assert.ok(!calls.some((c) => c.args.includes("DELETE")));
});

test("request-copilot-review keeps the error-review re-request inside the round cap", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-lingering-cap-zero-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\n\nrefinement:\n  maxCopilotRounds: 0\n", "utf8");
    const [usersEntry, prViewEntry, timelineEntry] = lingeringRequestEntries("2026-09-27T20:00:00Z");
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      usersEntry,
      prViewEntry,
      timelineEntry,
      // At the cap: the draft-gate round reset reads the gate-evidence comments,
      // then the auto-rerequest eligibility check reads the review threads.
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      { assertArgs: GRAPHQL_ARGS, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      timelineEntry,
    ], { repoRoot: tempDir });

    assert.equal(result.status, "round_cap_reached");
    assert.equal(calls.length, 7);
    assert.ok(!calls.some((c) => c.args.includes("DELETE") || c.args.includes("POST")));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("request-copilot-review treats pending review as already-requested even when a submitted current-head review exists", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"abc123","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"abc123"}},{"id":"r-2","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"abc123"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "already-requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
  assert.equal(calls.length, 2);
});

test("request-copilot-review treats a pending Copilot review as already-requested before mutating", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"abc123","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"abc123"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "already-requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review accepts --force-rerequest-review as a valid flag", async () => {
  // With cap not reached (0 reviews, default cap 5): flag is a no-op; normal flow applies.
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

  assert.equal(result.status, "requested");
});

test("request-copilot-review accepts an immediate Copilot review as proof the request succeeded", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[{"id":"r-2","author":{"login":"copilot-pull-request-reviewer[bot]"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review accepts review-surface presence (prior submitted Copilot review, unchanged after the request) as proof of an in-progress review — #1670 regression", async () => {
  // Reviewer-configured repo where @copilot is a silent no-op: after the requested_reviewers POST
  // the requested_reviewers stay empty, the review count does NOT increase (a
  // submitted Copilot review was already present in the before-state), and there
  // is no pending current-head review. The only signal preventing the
  // "did not appear in requested reviewers or fresh/in-progress Copilot reviews"
  // throw is the new reviewPresence.present branch (resolveCopilotReviewPresence).
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[{"id":"r-1","author":{"login":"copilot-pull-request-reviewer[bot]"}}]}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[{"id":"r-1","author":{"login":"copilot-pull-request-reviewer[bot]"}}]}\n',
    },
  ]);

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
});

test("request-copilot-review retries the post-request verification read on an empty-then-populated race and succeeds", async () => {
  // The requested-reviewer/review-list reads that verify a review request
  // landed are eventually consistent: this replays a first verification read
  // that still sees stale (empty) state, followed by a retry read that sees the
  // request landed. delayImpl is stubbed to resolve immediately so the test
  // stays fast while still exercising the real retry loop and delay schedule.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    {
      // First post-request verification read: still stale/empty.
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    // GraphQL cross-check (#1980): also blind here, so the retry loop below runs as before.
    GRAPHQL_NOT_OBSERVED_ENTRY,
    {
      // Retry read: the request has now landed.
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
  ], { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  assert.deepEqual(delayCalls, [5000]);
  // Pin the gh call sequence itself, not just the delay schedule: exactly one
  // the requested_reviewers POST (never re-issued per probe) and exactly the expected number of
  // verification reads (before-state check, stale post-request read, the
  // GraphQL cross-check, landed retry read) — `repeatLastOnOverflow` would
  // otherwise silently mask a surplus read past this exact sequence.
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
});

test("request-copilot-review reports the eventually-consistent requested fallback after the bounded verification retries stay empty on every surface (#1980)", async () => {
  // A genuinely successful code-0 POST whose verification (REST AND the
  // GraphQL cross-check) stays empty on every read must no longer throw the
  // "did not appear" error — it reports the requested fallback instead (#1980
  // item 3), since the request itself is real and a truly unavailable
  // reviewer is already classified `unavailable` via the 422 path above.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const emptyRequestedReviewersEntry = {
    assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
    stdout: '{"users":[],"teams":[]}\n',
  };
  const emptyReviewsEntry = {
    assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
    stdout: '{"reviews":[]}\n',
  };
  const entries = [
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    // Initial post-request verification read: stale.
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
    // GraphQL cross-check: also blind.
    GRAPHQL_NOT_OBSERVED_ENTRY,
    // One read per bounded retry — all stale.
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
  ];

  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], entries, { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
    detail: "Copilot review request POST succeeded but was not yet observable via requested_reviewers/reviews or GraphQL within the verification window; treating as eventually consistent rather than failing.",
  });
  // Pin the gh call sequence too: exactly one requested_reviewers POST and exactly the
  // expected number of verification reads (before-state check, plus one
  // initial post-request read, the GraphQL cross-check, and one per bounded
  // retry, all stale) — `repeatLastOnOverflow` would otherwise silently mask
  // a surplus read past this exact sequence.
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
  assert.deepEqual(delayCalls, [5000, 10000, 15000]);
});

test("request-copilot-review retries a throwing verification read inside the bounded window and recovers", async () => {
  // A transient gh failure (rate limit, 5xx, network) during the retry window
  // must not abort the helper outright: the request already landed by this
  // point, so a throwing read consumes its scheduled delay and re-probes on
  // the next attempt, exactly like the empty-result case, instead of
  // propagating immediately.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    {
      // Initial post-request read (pre-loop): still stale/empty.
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    // GraphQL cross-check (#1980): also blind here, so the retry loop below runs as before.
    GRAPHQL_NOT_OBSERVED_ENTRY,
    {
      // Loop attempt 0: the read itself throws (transient gh failure). The
      // second call inside fetchCopilotReviewState (pr view) is never reached.
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      exitCode: 1,
      stderr: "rate limited\n",
    },
    {
      // Loop attempt 1: recovers.
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
  ], { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  assert.deepEqual(delayCalls, [5000, 10000]);
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
});

test("request-copilot-review propagates the final attempt's error when every bounded retry read throws", async () => {
  // Every attempt in the retry window throws (persistent transient failure,
  // never a genuine empty-result). The generic "did not appear in requested
  // reviewers..." message is reserved for the case where reads succeed but
  // never observe the review; here the caller needs the underlying gh error
  // instead, so the last attempt's raw error propagates verbatim.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const throwingRequestedReviewersEntry = (label) => ({
    assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
    exitCode: 1,
    stderr: `rate limited (${label})\n`,
  });
  const entries = [
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    {
      // Initial post-request read (pre-loop): stale/empty, not a throw.
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    // GraphQL cross-check (#1980): also blind here, so the retry loop below runs as before.
    GRAPHQL_NOT_OBSERVED_ENTRY,
    throwingRequestedReviewersEntry("attempt 1"),
    throwingRequestedReviewersEntry("attempt 2"),
    throwingRequestedReviewersEntry("attempt 3, final"),
  ];

  await assert.rejects(
    () => runInProcess(["--repo", "owner/repo", "--pr", "17"], entries, { delayImpl }),
    (error) => {
      assert.equal(error.message, "gh command failed: rate limited (attempt 3, final)");
      assert.deepEqual(error.calls.map((call) => asGraphqlMarker(call.args)), [
        REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
        REQUEST_COPILOT_ARGS,
        REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
        GRAPHQL_ARGS,
        REQUESTED_REVIEWERS_ARGS,
        REQUESTED_REVIEWERS_ARGS,
        REQUESTED_REVIEWERS_ARGS,
      ]);
      assert.equal(error.calls.filter(isCopilotRequestCall).length, 1);
      return true;
    },
  );
  assert.deepEqual(delayCalls, [5000, 10000, 15000]);
});

test("request-copilot-review reports the eventually-consistent requested fallback when a mid-window throw recovers into empty reads (#1980)", async () => {
  // Mixed window: a non-final attempt throws, later attempts succeed but stay
  // empty. The recovery clears the recorded read error, so exhaustion yields
  // the eventually-consistent requested fallback (#1980 item 3), never a
  // throw — the stale mid-window error is not the last word.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const emptyVerificationPair = [
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
  ];
  const entries = [
    ...emptyVerificationPair,
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    // Initial post-request read: empty.
    ...emptyVerificationPair,
    // GraphQL cross-check: also blind.
    GRAPHQL_NOT_OBSERVED_ENTRY,
    // Attempt 1: throws mid-window.
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      exitCode: 1,
      stderr: "rate limited (attempt 1)\n",
    },
    // Attempts 2 and 3: recover but stay empty.
    ...emptyVerificationPair,
    ...emptyVerificationPair,
  ];

  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], entries, { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
    detail: "Copilot review request POST succeeded but was not yet observable via requested_reviewers/reviews or GraphQL within the verification window; treating as eventually consistent rather than failing.",
  });
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
  assert.deepEqual(delayCalls, [5000, 10000, 15000]);
});

test("request-copilot-review recovers when the INITIAL post-request read throws and a later read succeeds", async () => {
  // The initial post-request read sits inside the retry window: a throw there
  // consumes the first scheduled delay and re-probes instead of propagating,
  // so a transient blip immediately after a successful request self-heals.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const entries = [
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    // Initial post-request read: throws.
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      exitCode: 1,
      stderr: "rate limited (initial read)\n",
    },
    // Attempt 1: recovers, review observable.
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
      stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n',
    },
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
      stdout: '{"reviews":[]}\n',
    },
  ];
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], entries, { delayImpl });
  assert.equal(result.status, "requested");
  assert.deepEqual(delayCalls, [5000]);
  assert.equal(calls.filter(isCopilotRequestCall).length, 1);
});

test("request-copilot-review observes an active Copilot review request via GraphQL when REST verification is blind (#1980)", async () => {
  // Root-cause regression for #1980: the requested_reviewers GET and `gh pr
  // view --json reviews` both stay empty right after a genuinely successful
  // POST (GitHub's own eventual-consistency gap on this repo), but GraphQL's
  // reviewRequests connection DOES observe the active Copilot bot request —
  // the same state the GitHub UI renders. This must resolve on the FIRST
  // post-request check, with zero retries (delayImpl never invoked).
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    {
      assertArgs: GRAPHQL_ARGS,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewRequests: { nodes: [{ requestedReviewer: { __typename: "Bot", login: "copilot-pull-request-reviewer[bot]" } }] },
              reviews: { nodes: [] },
            },
          },
        },
      }) + "\n",
    },
  ]);

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  // No retries entered — the GraphQL cross-check resolves the first check.
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
  ]);
});

test("request-copilot-review observes a PENDING Copilot review on the current head via GraphQL when REST verification is blind (#1980)", async () => {
  // Same REST-blind race, but Copilot has already transitioned the request
  // into an in-progress PENDING review, which `gh pr view --json reviews`
  // does not surface for another actor (#1980 root cause item 2). GraphQL's
  // raw review nodes DO observe it — resolved via the current-head SHA match.
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"headRefOid":"headsha1","reviews":[]}\n' },
    { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"headRefOid":"headsha1","reviews":[]}\n' },
    {
      assertArgs: GRAPHQL_ARGS,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewRequests: { nodes: [] },
              reviews: { nodes: [{ state: "PENDING", author: { login: "copilot-pull-request-reviewer[bot]" }, commit: { oid: "headsha1" } }] },
            },
          },
        },
      }) + "\n",
    },
  ]);

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
  ]);
});

test("request-copilot-review ignores a stale Copilot review on an old head via GraphQL and continues to the retry window (#1980)", async () => {
  // A GraphQL review node on a STALE head (not the current headRefOid) must
  // not be misread as "the current request is already covered" — mirrors the
  // existing REST hasPendingReviewOnCurrentHead head-scoping. The retry loop
  // runs as if GraphQL had observed nothing.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"headRefOid":"headsha2","reviews":[]}\n' },
    { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"headRefOid":"headsha2","reviews":[]}\n' },
    {
      assertArgs: GRAPHQL_ARGS,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewRequests: { nodes: [] },
              reviews: { nodes: [{ state: "PENDING", author: { login: "copilot-pull-request-reviewer[bot]" }, commit: { oid: "oldheadsha" } }] },
            },
          },
        },
      }) + "\n",
    },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"headRefOid":"headsha2","reviews":[]}\n' },
  ], { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  assert.deepEqual(delayCalls, [5000]);
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
});

test("request-copilot-review fails closed on a GraphQL review node when the head SHA is unverifiable (no active request) and continues to the retry window (Copilot review thread on #1980)", async () => {
  // Fail-closed regression: when the current head SHA cannot be resolved
  // (headRefOid missing from the `before` read), a bare GraphQL review node
  // must NOT be read as "covers the current head" — only an active
  // reviewRequests entry may still resolve unconditionally. Pins the fix for
  // the head-scoping bug where `headSha === null` used to short-circuit to
  // `true` (fail-open) instead of `false` (fail-closed).
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    {
      assertArgs: GRAPHQL_ARGS,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewRequests: { nodes: [] },
              reviews: { nodes: [{ state: "PENDING", author: { login: "copilot-pull-request-reviewer[bot]" }, commit: { oid: "somesha" } }] },
            },
          },
        },
      }) + "\n",
    },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
  ], { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  // The GraphQL check must NOT resolve on the review node alone — the retry
  // window still runs (delayCalls non-empty) and the REST fallback resolves it.
  assert.deepEqual(delayCalls, [5000]);
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
});

test("request-copilot-review treats an active Copilot review REQUEST via GraphQL as observed regardless of head SHA verifiability", async () => {
  // The reviewRequests branch must stay unconditional: an active Copilot
  // review request independently satisfies the observable-in-progress check
  // even when the head SHA is unverifiable — only the review-node branch
  // fails closed on a null head SHA.
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    {
      assertArgs: GRAPHQL_ARGS,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewRequests: { nodes: [{ requestedReviewer: { __typename: "Bot", login: "copilot-pull-request-reviewer[bot]" } }] },
              reviews: { nodes: [] },
            },
          },
        },
      }) + "\n",
    },
  ]);

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  // No retries entered — the reviewRequests branch resolves the first check
  // unconditionally, even with an unverifiable (null) head SHA.
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
  ]);
});

test("request-copilot-review treats a GraphQL error as not-observed and continues to the retry window (#1980)", async () => {
  // Fail-soft contract: a GraphQL surface error (bad JSON, non-zero exit) is
  // treated as "not observed here" and never propagates as a throw — the
  // retry loop proceeds exactly as if GraphQL had observed nothing.
  const delayCalls = [];
  const delayImpl = async (ms) => {
    delayCalls.push(ms);
  };
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
    { assertArgs: GRAPHQL_ARGS, exitCode: 1, stderr: "GraphQL: rate limited\n" },
    { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
    { assertArgs: PR_VIEW_ARGS, stdout: '{"reviews":[]}\n' },
  ], { delayImpl });

  assert.deepEqual(result, {
    ok: true,
    status: "requested",
    repo: "owner/repo",
    pr: 17,
    reviewer: "Copilot",
  });
  assert.deepEqual(delayCalls, [5000]);
  assert.deepEqual(calls.map((call) => asGraphqlMarker(call.args)), [
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    REQUEST_COPILOT_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
    GRAPHQL_ARGS,
    REQUESTED_REVIEWERS_ARGS, PR_VIEW_ARGS,
  ]);
});

test("request-copilot-review normalizes known unrequestable/unavailable failures", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stderr: "gh: Reviews may only be requested from collaborators.\n",
        exitCode: 1,
      },
      // post-422: check if Copilot already has a review on current head
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      // post-failure verification: Copilot is still not in requested_reviewers
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      // post-failure verification: no pending Copilot review
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "unavailable",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      detail: "gh: Reviews may only be requested from collaborators.",
    });
});

test("request-copilot-review returns already-requested when 422 but Copilot is in requested_reviewers", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      // before: Copilot not in requested_reviewers yet
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      // request: GitHub returns 422
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stderr: "gh: Reviews may only be requested from collaborators.\n",
        exitCode: 1,
      },
      // post-422: check if Copilot already has a review on current head
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      // post-failure verification: Copilot now appears in requested_reviewers
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"copilot-pull-request-reviewer[bot]"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "already-requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review returns already-requested when 422 but Copilot has a pending review", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      // before: Copilot not in requested_reviewers
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      // request: GitHub returns 422
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stderr: "gh: Reviews may only be requested from collaborators.\n",
        exitCode: 1,
      },
      // post-422: check if Copilot already has a review on current head — finds pending review
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"abc123","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"abc123"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "already-requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review does not treat a stale pending Copilot review as already-requested before mutating", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review ignores a stale pending Copilot review after 422 and stays unavailable", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stderr: "gh: Reviews may only be requested from collaborators.\n",
        exitCode: 1,
      },
      // post-422: check if Copilot already has a review on current head — stale review on old head, no match
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"PENDING","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "unavailable",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      detail: "gh: Reviews may only be requested from collaborators.",
    });
});

test("request-copilot-review wraps invalid gh JSON deterministically", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-json-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: "not-json\n",
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      ok: false,
      error: "Invalid JSON from gh requested reviewers",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review rejects malformed arguments deterministically", async () => {
  const missingPr = await runNode(["--repo", "owner/repo"]);
  assert.equal(missingPr.code, 1);
  assert.equal(missingPr.stdout, "");
  const missingPrErr = JSON.parse(missingPr.stderr);
  assert.equal(missingPrErr.ok, false);
  assert.equal(missingPrErr.error, "Requesting Copilot review requires both --repo <owner/name> and --pr <number>");
  assert.equal(missingPrErr.hint, "run with --help for usage");

  const zeroPr = await runNode(["--repo", "owner/repo", "--pr", "0"]);
  assert.equal(zeroPr.code, 1);
  assert.equal(zeroPr.stdout, "");
  const zeroPrErr = JSON.parse(zeroPr.stderr);
  assert.equal(zeroPrErr.ok, false);
  assert.equal(zeroPrErr.error, "--pr must be a positive integer");
  assert.equal(zeroPrErr.hint, "run with --help for usage");

  const badRepo = await runNode(["--repo", " owner / repo ", "--pr", "17"]);
  assert.equal(badRepo.code, 1);
  assert.equal(badRepo.stdout, "");
  const badRepoErr = JSON.parse(badRepo.stderr);
  assert.equal(badRepoErr.ok, false);
  assert.equal(badRepoErr.error, "--repo must match <owner/name>");
  assert.equal(badRepoErr.hint, "run with --help for usage");

  const unknown = await runNode(["--repo", "owner/repo", "--pr", "17", "--wat"]);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, "");
  const unknownErr = JSON.parse(unknown.stderr);
  assert.equal(unknownErr.ok, false);
  assert.equal(unknownErr.error, "Unknown argument: --wat");
  assert.equal(unknownErr.hint, "run with --help for usage");

  const forceWithUnknown = await runNode(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review", "--wat"]);
  assert.equal(forceWithUnknown.code, 1);
  const forceWithUnknownErr = JSON.parse(forceWithUnknown.stderr);
  assert.equal(forceWithUnknownErr.error, "Unknown argument: --wat");
});

test("request-copilot-review --help prints usage and exits 0", async () => {
  const helpLong = await runNode(["--help"]);
  assert.equal(helpLong.code, 0);
  assert.equal(helpLong.stderr, "");
  assert(helpLong.stdout.includes("request-copilot-review.mjs"), `expected script name in help, got: ${helpLong.stdout}`);
  assert(helpLong.stdout.includes("--repo"), `expected --repo in help`);
  assert(helpLong.stdout.includes("--pr"), `expected --pr in help`);

  const helpShort = await runNode(["-h"]);
  assert.equal(helpShort.code, 0);
  assert.equal(helpShort.stderr, "");
  assert.equal(helpShort.stdout, helpLong.stdout);
});

test("checkForCopilotComments blocks when @copilot comment found from non-Copilot author", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: JSON.stringify({ id: 1001, body: "@copilot Please re-review this PR", user: { login: "human-dev" } }) + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.equal(result.blocked, true);
  assert.deepEqual(result.violationCommentIds, [1001]);
});

test("checkForCopilotComments passes when no @copilot comments found", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: JSON.stringify({ id: 1001, body: "LGTM!", user: { login: "human-dev" } }) + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.equal(result.blocked, false);
  assert.deepEqual(result.violationCommentIds, []);
});

test("checkForCopilotComments ignores @copilot in Copilot-authored comments", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: JSON.stringify({ id: 2001, body: "I see you mentioned @copilot in your message", user: { login: "copilot-pull-request-reviewer[bot]" } }) + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.equal(result.blocked, false);
  assert.deepEqual(result.violationCommentIds, []);
});

test("checkForCopilotComments reports all violation comments when multiple found", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: [JSON.stringify({ id: 3001, body: "@copilot review please", user: { login: "dev-a" } }), JSON.stringify({ id: 3002, body: "/copilot re-review", user: { login: "dev-b" } })].join("\n") + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.equal(result.blocked, true);
  assert.deepEqual(result.violationCommentIds, [3001, 3002]);
});

test("checkForCopilotComments exempts a summon literal quoted inside an inline code span", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: JSON.stringify({
          id: 4001,
          body: "Gate finding: quoting the `/copilot` prohibition rule from the anti-summon guard.",
          user: { login: "human-dev" },
        }) + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.equal(result.blocked, false);
  assert.deepEqual(result.violationCommentIds, []);
});

test("checkForCopilotComments exempts a summon literal quoted inside a fenced code block", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: JSON.stringify({
          id: 4002,
          body: "Anti-summon rule excerpt:\n```\n@copilot re-review\n```\nDo not post this literally.",
          user: { login: "human-dev" },
        }) + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.equal(result.blocked, false);
  assert.deepEqual(result.violationCommentIds, []);
});

test("request-copilot-review --silent exits 0 only when status is requested", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-silent-requested-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--silent"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review --silent exits non-zero for a non-requested status (honest status semantics)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-silent-non-requested-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"isDraft":false,"state":"OPEN","number":17,"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"newsha"}}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

    // suppressed_same_head_clean is not "requested": ok:true in the JSON body
    // must NOT read as a placed request under --silent.
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--silent"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Per-status --silent exit contract: every non-"requested" outcome exits
// non-zero. Stub sequences mirror the corresponding non-silent status tests.
const SILENT_NON_REQUESTED_CASES = {
  "already-requested": {
    args: [],
    entries: [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ],
  },
  unavailable: {
    args: [],
    entries: [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stderr: "gh: Reviews may only be requested from collaborators.\n",
        exitCode: 1,
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"reviews":[]}\n',
      },
    ],
  },
  round_cap_reached: {
    args: [],
    entries: [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha5"}}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ],
  },
  no_changes_since_last_review: {
    args: ["--force-rerequest-review"],
    entries: [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"currentsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"currentsha"}}]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: "[[]]\n",
      },
      EMPTY_REVIEW_STREAM_ENTRY,
    ],
  },
  suppressed_draft: {
    args: [],
    entries: [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"isDraft":true,"state":"OPEN","number":17,"reviews":[]}\n',
      },
    ],
  },
};

for (const [status, { args, entries }] of Object.entries(SILENT_NON_REQUESTED_CASES)) {
  test(`request-copilot-review --silent exits non-zero for status ${status}`, async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), `dev-loops-request-copilot-silent-${status.replace(/_/g, "-")}-`));

    try {
      const env = await writeGhStub(tempDir, entries);

      // Confirm the stub sequence actually produces the status under test.
      const plain = await runNode(["--repo", "owner/repo", "--pr", "17", ...args], { env });
      assert.equal(plain.code, 0);
      assert.equal(JSON.parse(plain.stdout).status, status);

      // Rewind the sequential stub for the second (silent) invocation.
      await writeFile(env.GH_COUNTER_PATH, "0\n", "utf8");
      const silent = await runNode(["--repo", "owner/repo", "--pr", "17", ...args, "--silent"], { env });
      assert.equal(silent.code, 1);
      assert.equal(silent.stdout, "");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

const BLOCKED_REGRESSION_GH_ENTRIES = [
  {
    assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
    stdout: '{"users":[],"teams":[]}\n',
  },
  {
    assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
    stdout: '{"isDraft":false,"state":"OPEN","number":17,"reviews":[]}\n',
  },
  {
    assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
    // A draft-gate verdict comment quoting the anti-summon rule as bare text
    // (not code-spanned) — the literal live-PR shape that self-deadlocked.
    stdout: JSON.stringify({
      id: 5001,
      body: "Findings summary: violates the /copilot prohibition rule.",
      user: { login: "human-dev" },
    }) + "\n",
  },
];

test("request-copilot-review self-deadlock regression: blocked_by_copilot_comment reports ok:true but is not a placed request", async () => {
  // env: {} (no GH_SEQUENCE_PATH) so the copilot-comment check runs end to end.
  const { result: parsed } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], BLOCKED_REGRESSION_GH_ENTRIES, { env: {} });
  assert.equal(parsed.status, "blocked_by_copilot_comment");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.violationCommentIds, [5001]);
});

test("request-copilot-review self-deadlock regression: --silent exits non-zero for blocked_by_copilot_comment", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-blocked-regression-silent-"));

  try {
    const env = await writeGhStubWithCommentCheck(tempDir, BLOCKED_REGRESSION_GH_ENTRIES);

    // Honest status: ok:true in the JSON body must NOT be read as a placed
    // request. --silent exits non-zero because status !== "requested" — this is
    // the exact contract violated in the live deadlock (two 30-minute watch
    // cycles ran against a request that was never placed).
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--silent"], { env });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review blocks request when PR is in draft state", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"isDraft":true,"state":"OPEN","number":17,"reviews":[]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "suppressed_draft",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      detail: "PR is in draft state; review requests are blocked until the PR is marked ready for review.",
    });
});

test("request-copilot-review draft check takes precedence over round cap", async () => {
  const { result: parsed } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"isDraft":true,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"abc"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"def"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"ghi"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"jkl"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"mno"}}]}\n',
      },
    ]);

  assert.equal(parsed.status, "suppressed_draft");
});

test("request-copilot-review returns round_cap_reached when cap is exhausted without force flag", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha5"}}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "round_cap_reached",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      completedRounds: 5,
      maxRounds: 2,
      detail: "Round cap of 2 reached with 5 completed rounds. No further re-requests will be made.",
    });
});

test("request-copilot-review --lightweight enforces the composed cap: light PR at 1 completed round returns round_cap_reached (#1210)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-lightweight-cap-"));

  try {
    // Full cap 5, lightweight cap defaults to 1 -> composed cap = min(1, 5) = 1.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "",
      "refinement:",
      "  maxCopilotRounds: 5",
      "  requireCopilotConvergenceAtLatestHead: true",
      "",
      "localImplementation:",
      "  lightMode:",
      "    enabled: true",
      "    maxFiles: 2",
      "    maxLines: 20",
      "",
    ].join("\n"), "utf8");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--lightweight"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.status, "round_cap_reached");
    assert.equal(parsed.completedRounds, 1);
    assert.equal(parsed.maxRounds, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review refuses immediately when refinement.maxCopilotRounds: 0 (full PR, cap-0 must not be ignored)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-cap-zero-full-"));

  try {
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "",
      "refinement:",
      "  maxCopilotRounds: 0",
      "",
    ].join("\n"), "utf8");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"sha1","isDraft":false,"state":"OPEN","number":17,"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    // Before the fix, `effectiveCap > 0` was false for cap 0, so maxRounds stayed
    // at the built-in default of 5 and this first-ever request would have gone
    // through as "requested" instead of being refused.
    assert.equal(parsed.status, "round_cap_reached");
    assert.equal(parsed.completedRounds, 0);
    assert.equal(parsed.maxRounds, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review refuses immediately when the composed lightweight cap is 0 (cap-0 must not be ignored, #1210)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-cap-zero-lightweight-"));

  try {
    // refinement.maxCopilotRounds: 0 disables Copilot rounds everywhere,
    // including lightweight, per resolveEffectiveCopilotRoundCap's contract.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "",
      "refinement:",
      "  maxCopilotRounds: 0",
      "",
      "localImplementation:",
      "  lightMode:",
      "    enabled: true",
      "    maxFiles: 2",
      "    maxLines: 20",
      "",
    ].join("\n"), "utf8");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"sha1","isDraft":false,"state":"OPEN","number":17,"reviews":[]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--lightweight"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.status, "round_cap_reached");
    assert.equal(parsed.completedRounds, 0);
    assert.equal(parsed.maxRounds, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review --lightweight with an unloadable config fails closed with config_load_failed (no default cap)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-lightweight-broken-config-"));

  try {
    // Invalid config (fails schema validation) — loadDevLoopConfig() returns
    // errors, not a thrown exception, for this shape.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nnot_a_real_key: true\n", "utf8");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--lightweight"], { env, cwd: tempDir });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /config_load_failed/);
    assert.equal(JSON.parse(result.stderr.trim().split("\n").at(-1)).code, "config_load_failed");
    assert.equal(result.stdout.trim(), "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review respects low-signal refinement config before auto re-requesting at round cap", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-roundcap-low-signal-"));

  try {
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "",
      "refinement:",
      "  maxCopilotRounds: 2",
      "  requireCopilotConvergenceAtLatestHead: true",
      "  lowSignal:",
      "    enabled: true",
      "    roundThreshold: 1",
      "    maxComments: 1",
      "",
    ].join("\n"), "utf8");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha5"}}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      status: "round_cap_reached",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      completedRounds: 5,
      maxRounds: 2,
      detail: "Round cap of 2 reached with 5 completed rounds. No further re-requests will be made.",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("request-copilot-review does NOT auto re-request at round cap when new commits land after resolved comments (no illegal over-cap re-request)", async () => {
  const { result: output } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}}],"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}\n',
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
    ]);

  // At the cap, a head advance no longer re-opens an automatic Copilot re-request.
  // The round cap is respected; the pre_approval_gate reviews the current head.
  assert.equal(output.ok, true);
  assert.equal(output.status, "round_cap_reached");
  assert.equal(output.reviewer, "Copilot");
});

test("request-copilot-review --force-rerequest-review allows re-request when cap reached and new commits exist", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        // 5 reviews all on older commits; current head is "newsha" (different from last review "sha5")
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha5"}}]}\n',
      },
      {
        // #896: cap reached on the raw count → re-derive with the draft-gate round
        // reset. No clean draft_gate comment here, so the count is unchanged (5).
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: "[[]]\n",
      },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        // AC2 convergence carry-forward: delta since the last reviewed head (sha5)
        // touches Copilot's review surface (a code file), so it re-opens the round.
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      // #2292: base-ref read is unavailable → the main-relative exclusion is
      // skipped (fail-open) and the raw delta is used, exactly as before.
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "\n" },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
        stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha5"}}]}\n',
      },
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "requested",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
    });
});

test("request-copilot-review --force-rerequest-review refuses when cap reached and no new commits", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        // 5 reviews, last review commit.oid matches current headRefOid ("currentsha")
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"currentsha","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"currentsha"}}]}\n',
      },
      {
        // #896: cap reached on the raw count → re-derive with the draft-gate round
        // reset. No clean draft_gate comment here, so the count is unchanged (5).
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: "[[]]\n",
      },
      EMPTY_REVIEW_STREAM_ENTRY,
    ]);

  assert.deepEqual(result, {
      ok: true,
      status: "no_changes_since_last_review",
      repo: "owner/repo",
      pr: 17,
      reviewer: "Copilot",
      detail: "No changes since last Copilot review. --force-rerequest-review requires new commits on the PR head.",
      completedRounds: 5,
      maxRounds: 2,
    });
});

test("the draft-gate round reset sees a clean verdict that lives only in the review stream", async () => {
  // The round's verdict is a PR review, not an issue comment. Reading only the
  // issue-comment stream would miss the reset and refuse as cap-reached.
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"bbb2222","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"aaa1111"},"submittedAt":"2026-06-01T00:00:00Z"},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"aaa1111"},"submittedAt":"2026-06-02T00:00:00Z"}]}\n',
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: JSON.stringify([[{
          id: 4001,
          state: "COMMENTED",
          submitted_at: "2026-06-03T00:00:00Z",
          body: "Gate review: draft_gate\nReviewed head SHA: aaa1111\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review",
        }]]) + "\n",
      },
      // #2316: below the (now-reset) round cap, the same convergence-carry
      // decision the cap path uses is consumed here too. The delta since the
      // last reviewed head carries a genuine code file → carryForward stays
      // false → the round-cap-reset "requested" outcome is preserved.
      {
        assertArgs: ["api", "repos/owner/repo/compare/aaa1111...bbb2222"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
      {
        assertArgs: ["api", "repos/owner/repo/compare/main...bbb2222"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: '{"headRefOid":"bbb2222","reviews":[]}\n' },
    ]);

  // Every counted review predates the review-stream draft-gate verdict, so the
  // reset drops the count below the cap and the request is placed.
  assert.equal(result.status, "requested");
});

// The carried-convergence predicate reads the live thread list only after the
// delta carries; a carried convergence needs zero unresolved threads.
const NO_THREADS_ENTRY = { assertArgs: ["api", "graphql"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' };
const NO_BASE_REF_ENTRY = { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "" };

// AC2 (#1326): at the round cap, a post-convergence head bump whose delta since the
// last Copilot-reviewed head is a PROVABLE pure doc/prose bump must NOT force a fresh
// blocking Copilot round — even under --force-rerequest-review with new commits.
const fiveCopilotReviewsAt = (headRefOid) =>
  `{"headRefOid":"${headRefOid}","reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha1"}},{"id":"r-2","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}},{"id":"r-3","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha3"}},{"id":"r-4","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha4"}},{"id":"r-5","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha5"}}]}\n`;

test("request-copilot-review --force-rerequest-review suppresses a pure doc/prose post-convergence bump instead of forcing a fresh round (#1326)", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        // Delta since the last reviewed head (sha5) is docs-only → provably outside
        // Copilot's review surface → carry forward, no fresh round.
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }, { filename: "README.md", status: "modified" }] }) + "\n",
      },
      NO_BASE_REF_ENTRY,
      NO_THREADS_ENTRY,
    ]);

  assert.equal(result.status, "suppressed_post_convergence_docs_only");
  assert.match(result.detail, /review surface \([^)]+\); no fresh/);
  assert.equal(result.completedRounds, 5);
  assert.equal(result.maxRounds, 2);
  // No fresh blocking round was placed: the requested_reviewers POST never ran.
  assert.equal(calls.some(isCopilotRequestCall), false);
});

test("request-copilot-review --force-rerequest-review suppresses an INTEGRATE-ONLY base-move (merged-base code, no PR-own surface) instead of forcing a fresh round (#2292)", async () => {
  // The delta since the last reviewed head carries a CODE file, but that file was
  // merged in from the base branch (identical to the base at HEAD), so it is NOT
  // PR-own. The base-relative exclusion reduces the delta to empty → an
  // integrate-only base-move → the round is suppressed rather than deadlocking
  // against the round cap on byte-identical already-reviewed code.
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        // Incremental delta sha5..newsha: a code file (merged from base).
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      // #2292: dedicated base-ref read for the main-relative exclusion.
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
      {
        // Base-relative compare: src/foo.mjs is already on main (identical) → not
        // PR-own → reduced delta empty → integrate-only base-move → carry.
        assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [] }) + "\n",
      },
      NO_THREADS_ENTRY,
    ]);

  assert.equal(result.status, "suppressed_post_convergence_docs_only");
  assert.equal(calls.some(isCopilotRequestCall), false, "no fresh Copilot round is placed for an integrate-only base-move");
});

test("request-copilot-review --force-rerequest-review STILL re-opens when a genuine PR-own code file changed since the last review (#2292 fail-closed)", async () => {
  // The base-relative compare shows src/foo.mjs IS PR-own (differs from base), so
  // the reduced delta keeps it → touches Copilot's surface → a fresh round is
  // required, exactly as before. The main-relative reduction never carries a real
  // PR-own change.
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
      {
        // src/foo.mjs differs from base → PR-own → kept in the reduced delta.
        assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.equal(result.status, "requested");
});

test("request-copilot-review --force-rerequest-review at the cap places a request when a docs-only delta still has an unresolved thread", async () => {
  // Carried convergence needs zero unresolved threads, so the cap site does
  // not suppress: the forced over-cap request is placed.
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }] }) + "\n",
      },
      NO_BASE_REF_ENTRY,
      { assertArgs: ["api", "graphql"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"id":"t-1","isResolved":false,"comments":{"nodes":[]}}]}}}}}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.notEqual(result.status, "suppressed_post_convergence_docs_only");
  assert.equal(result.status, "requested");
  assert.equal(calls.some(isCopilotRequestCall), true);
});

// #2316: the same convergence-carry decision must also fire BELOW the round
// cap (not just at the cap under --force-rerequest-review). One prior
// COMMENTED Copilot review on an old commit keeps completedRounds (1) under
// the fixture cap (2), so the cap block never runs — only the below-cap
// consumption site does.
test("request-copilot-review suppresses an integrate-only base-move BELOW the round cap (no forced round)", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      {
        // Fresh head with no submitted review on it yet — no pending review either,
        // so detectSameHeadCleanConvergence returns false early with no gh call.
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}}]}\n',
      },
      {
        // Incremental delta sha2..newsha carries a code file (merged from base).
        assertArgs: ["api", "repos/owner/repo/compare/sha2...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
      {
        // Base-relative compare: src/foo.mjs is already on main (identical) → not
        // PR-own → reduced delta empty → integrate-only base-move → carry.
        assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [] }) + "\n",
      },
      NO_THREADS_ENTRY,
    ]);

  assert.equal(result.status, "suppressed_post_convergence_docs_only");
  assert.equal(calls.some(isCopilotRequestCall), false, "no fresh Copilot round is placed for a below-cap integrate-only base-move");
});

test("request-copilot-review STILL requests below the cap when a genuine PR-own change crossed the base-move (fail-safe)", async () => {
  const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/compare/sha2...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
      {
        // src/foo.mjs differs from base → PR-own → kept in the reduced delta.
        assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: '{"headRefOid":"newsha","reviews":[]}\n' },
    ]);

  assert.equal(result.status, "requested");
  // Proves the base-relative reduction actually ran (and rejected on the
  // PR-own file) rather than the below-cap consumption block being absent or
  // a mock-arg mismatch failing closed to a request for an unrelated reason.
  assert.ok(
    calls.some((call) => Array.isArray(call.args) && call.args.includes("repos/owner/repo/compare/main...newsha")),
    "base-relative reduction ran",
  );
});

test("request-copilot-review --force-rerequest-review re-opens the round when a doc bump also carries a code file (#1326 preserves the exception)", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        // Mixed delta: a code file alongside a doc file → touches Copilot's surface → re-open.
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }, { filename: "src/foo.mjs", status: "modified" }] }) + "\n",
      },
      // #2292: base-ref unavailable → main-relative exclusion skipped (fail-open); the raw mixed delta re-opens.
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "\n" },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.equal(result.status, "requested");
});

test("request-copilot-review --force-rerequest-review fails closed and re-opens when the compare page is at the 300-file cap (possibly truncated) (#1326)", async () => {
  // GitHub's compare API caps `files` at 300 per page. A list AT the cap may be
  // truncated: a code/test/config/CI file beyond position 300 would be invisible.
  // Here the first 300 entries are all docs — trusting this page would wrongly
  // suppress an unreviewed code change past the cap. The guard fails closed → re-open.
  const threeHundredDocs = Array.from({ length: 300 }, (_, i) => ({
    filename: `docs/page-${i}.md`,
    status: "modified",
  }));
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: threeHundredDocs }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.equal(result.status, "requested");
});

test("request-copilot-review --force-rerequest-review fails closed and re-opens when the delta contains a rename into a doc path (#1326)", async () => {
  // A code file renamed into a docs/-shaped destination path must NOT be misread as
  // pure-doc from its destination alone. Any rename/copy row fails the delta closed → re-open.
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/x.md", status: "renamed" }] }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.equal(result.status, "requested");
});

test("request-copilot-review --force-rerequest-review fails closed and re-opens when the compare call fails (#1326)", async () => {
  // A non-zero gh compare exit leaves the delta unknown — it must never be trusted
  // as pure-doc. The delta lookup returns null → re-open the round.
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stderr: "gh: Not Found\n",
        exitCode: 1,
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.equal(result.status, "requested");
});

test("request-copilot-review --force-rerequest-review fails closed and re-opens when the delta is not a provable linear advance (#1326)", async () => {
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      {
        // History was rewritten (rebase/amend): base is not a strict ancestor →
        // status "diverged" → destination-path list is untrustworthy → fail closed → re-open.
        assertArgs: ["api", "repos/owner/repo/compare/sha5...newsha"],
        stdout: JSON.stringify({ status: "diverged", files: [{ filename: "docs/guide.md", status: "modified" }] }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ]);

  assert.equal(result.status, "requested");
});

// Operator-authorized post-convergence suppression marker (#1441): withdraw-
// copilot-review-request.mjs writes this marker, scoped to an exact head, only
// after an explicit operator withdrawal on a head-advanced, provably docs-only
// delta. request-copilot-review.mjs must honor it BELOW the round cap too —
// unlike the AC2 carry-forward check above, which only applies at the cap —
// so a below-cap re-request cannot immediately re-strand the same head.
describe("operator-authorized post-convergence suppression marker (#1441)", () => {
  async function withTempCheckpointDir(fn) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "request-suppression-"));
    try {
      await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // The status names the mode: strict keeps the docs-only status, the default
  // converged-once mode reports the plain post-convergence status.
  for (const [mode, root, expectedStatus] of [
    ["strict", () => capFixtureRepoRoot, "suppressed_post_convergence_docs_only"],
    ["converged-once", () => convergedOnceFixtureRepoRoot, "suppressed_post_convergence"],
  ]) {
    it(`${mode}: returns ${expectedStatus} BELOW the round cap when the marker matches the current head`, async () => {
      await withTempCheckpointDir(async (checkpointDir) => {
        await writeSuppressionMarker(
          { repo: "owner/repo", pr: 17, headSha: "newsha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump", operatorReason: "Copilot declined a converged reword" },
          { checkpointDir },
        );
        const { runChild, calls } = makeGhMock([
          { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
          {
            assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
            stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
          },
          {
            assertArgs: ["api", "repos/owner/repo/compare/oldsha...newsha"],
            stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/adr-0041.md", status: "modified" }] }) + "\n",
          },
          NO_BASE_REF_ENTRY,
          NO_THREADS_ENTRY,
        ], { repeatLastOnOverflow: true });
        const result = await performCopilotReviewRequest(
          { repo: "owner/repo", pr: 17, checkpointDir },
          { env: { GH_SEQUENCE_PATH: "1" }, ghCommand: "gh", runChild, repoRoot: root() },
        );
        assert.equal(result.status, expectedStatus);
        assert.equal(calls.some(isCopilotRequestCall), false, "no fresh request should be placed");
      });
    });
  }

  it("ignores a marker for a DIFFERENT head — falls through to a normal request", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      await writeSuppressionMarker(
        { repo: "owner/repo", pr: 17, headSha: "stalesha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump" },
        { checkpointDir },
      );
      const { runChild, calls } = makeGhMock([
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
        {
          assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
          stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
        },
        // #2316: the marker doesn't match this head, so falls through to the
        // below-cap convergence-carry consumption. A genuine code file in the
        // delta keeps carryForward false → the request is still placed.
        {
          assertArgs: ["api", "repos/owner/repo/compare/oldsha...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
        },
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
        {
          assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
        },
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
        {
          assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
          stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
        },
      ], { repeatLastOnOverflow: true });
      const result = await performCopilotReviewRequest(
        { repo: "owner/repo", pr: 17, checkpointDir },
        { env: { GH_SEQUENCE_PATH: "1" }, ghCommand: "gh", runChild, repoRoot: capFixtureRepoRoot },
      );
      assert.equal(result.status, "requested");
      assert.ok(calls.some(isCopilotRequestCall), "a real request must still be placed");
    });
  });

  it("re-verifies live rather than trusting the marker's stored reason — a delta that now touches Copilot's surface still re-requests", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      await writeSuppressionMarker(
        { repo: "owner/repo", pr: 17, headSha: "newsha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump (stale claim)" },
        { checkpointDir },
      );
      const { runChild, calls } = makeGhMock([
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
        {
          assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
          stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
        },
        {
          // Live re-verification finds a code file in the delta — the marker's
          // stored claim is stale/wrong and must not be trusted blindly.
          assertArgs: ["api", "repos/owner/repo/compare/oldsha...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
        },
        // The marker re-verification uses the shared delta basis, so it also
        // runs the base-relative reduction: still a PR-own code file.
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
        {
          assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
        },
        // The marker check doesn't suppress, so the flow falls through to the
        // below-cap carried-convergence check, which independently re-derives
        // the same delta — still a genuine code file, so the request is placed.
        {
          assertArgs: ["api", "repos/owner/repo/compare/oldsha...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
        },
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefName", "--jq", ".baseRefName"], stdout: "main\n" },
        {
          assertArgs: ["api", "repos/owner/repo/compare/main...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/foo.mjs", status: "modified" }] }) + "\n",
        },
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
        {
          assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
          stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"oldsha"}}]}\n',
        },
      ], { repeatLastOnOverflow: true });
      const result = await performCopilotReviewRequest(
        { repo: "owner/repo", pr: 17, checkpointDir },
        { env: { GH_SEQUENCE_PATH: "1" }, ghCommand: "gh", runChild, repoRoot: capFixtureRepoRoot },
      );
      assert.equal(result.status, "requested");
      assert.ok(calls.some(isCopilotRequestCall), "a real request must still be placed");
    });
  });
});

// Converged-once mode (refinement.requireCopilotConvergenceAtLatestHead:
// false, the default): a converged latest Copilot review on an earlier head
// stands for the current head, whatever the delta. No compare call runs.
describe("converged-once mode suppresses a post-convergence request as suppressed_post_convergence", () => {
  const convergedOnce = { repoRoot: null };
  beforeAll(() => { convergedOnce.repoRoot = convergedOnceFixtureRepoRoot; });
  const REQUESTED_NONE_ENTRY = { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' };
  const isCompareCall = (call) => call.args.some((arg) => typeof arg === "string" && arg.includes("/compare/"));

  it("below the round cap", async () => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      REQUESTED_NONE_ENTRY,
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","body":"","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}}]}\n',
      },
      NO_THREADS_ENTRY,
    ], convergedOnce);
    assert.equal(result.status, "suppressed_post_convergence");
    assert.match(result.detail, /earlier head \(the latest Copilot review converged on an earlier head; converged-once mode does not check the delta/);
    assert.equal(result.completedRounds, undefined);
    assert.equal(calls.some(isCopilotRequestCall), false);
    assert.equal(calls.some(isCompareCall), false);
  });

  it("at the round cap, where the automatic re-request is decided", async () => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      REQUESTED_NONE_ENTRY,
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      NO_THREADS_ENTRY,
    ], convergedOnce);
    assert.equal(result.status, "suppressed_post_convergence");
    assert.equal(result.completedRounds, 5);
    assert.equal(result.maxRounds, 2);
    assert.equal(calls.some(isCopilotRequestCall), false);
    assert.equal(calls.some(isCompareCall), false);
  });

  it("under --force-rerequest-review at the round cap", async () => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      REQUESTED_NONE_ENTRY,
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      NO_THREADS_ENTRY,
    ], convergedOnce);
    assert.equal(result.status, "suppressed_post_convergence");
    assert.equal(calls.some(isCopilotRequestCall), false);
    assert.equal(calls.some(isCompareCall), false);
  });

  it("still requests when the latest review is not converged (an unresolved thread)", async () => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      REQUESTED_NONE_ENTRY,
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
        stdout: '{"headRefOid":"newsha","isDraft":false,"state":"OPEN","number":17,"reviews":[{"id":"r-1","state":"COMMENTED","body":"","author":{"login":"copilot-pull-request-reviewer[bot]"},"commit":{"oid":"sha2"}}]}\n',
      },
      { assertArgs: ["api", "graphql"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"id":"t-1","isResolved":false,"comments":{"nodes":[]}}]}}}}}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: '{"headRefOid":"newsha","reviews":[]}\n' },
    ], convergedOnce);
    assert.equal(result.status, "requested");
    assert.equal(calls.some(isCopilotRequestCall), true);
  });

  // At the cap, an unconverged latest review falls through to the existing
  // round-cap paths: round_cap_reached without the force flag, and the
  // --force-rerequest-review reopen with it.
  const UNRESOLVED_THREAD_ENTRY = { assertArgs: ["api", "graphql"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"id":"t-1","isResolved":false,"comments":{"nodes":[]}}]}}}}}\n' };

  it("at the round cap with an unconverged latest review returns round_cap_reached", async () => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      REQUESTED_NONE_ENTRY,
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      UNRESOLVED_THREAD_ENTRY,
    ], convergedOnce);
    assert.notEqual(result.status, "suppressed_post_convergence");
    assert.equal(result.status, "round_cap_reached");
    assert.equal(calls.some(isCopilotRequestCall), false);
  });

  it("at the round cap with an unconverged latest review, --force-rerequest-review reopens the round", async () => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17", "--force-rerequest-review"], [
      REQUESTED_NONE_ENTRY,
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      EMPTY_REVIEW_STREAM_ENTRY,
      UNRESOLVED_THREAD_ENTRY,
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"], stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"], stdout: fiveCopilotReviewsAt("newsha") },
    ], convergedOnce);
    assert.notEqual(result.status, "suppressed_post_convergence");
    assert.equal(result.status, "requested");
    assert.equal(calls.some(isCopilotRequestCall), true);
  });
});

// GATE-EXEC-FIXER-DISPOSITION-BOUNDARY (PR 2647 replay): a verify that failed on missing arguments wrote no
// checkpoint, then the request ran. A delivered tackled handoff with no checkpoint for the live head lets the
// request proceed with a fixerDispositionWarning (not_verified) that names the unverified threads.
const FIXER_HEAD = "abc9988776";
async function withFixerHandoff(fn, { checkpoint = false, active, receiptMtime } = {}) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-request-copilot-fixer-"));
  try {
    const { initGitFixture } = await import("../_helpers.mjs");
    initGitFixture(repoRoot);
    const fixerDir = path.join(repoRoot, "tmp", "gate-fixer", "owner-repo", "pr-17");
    await mkdir(path.join(fixerDir, "f1-0000abcd"), { recursive: true });
    const handoff = { headSha: FIXER_HEAD, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: "fed9876543fed9876543fed9876543fed9876543", disposition: "tackled" }] };
    await writeFile(path.join(fixerDir, "f1-0000abcd", "fixer-disposition.json"), JSON.stringify(handoff));
    if (active) {
      const head = "a".repeat(40);
      const output = path.join(fixerDir, "f1-0000abcd", "fixer-disposition.json");
      const source = path.join(fixerDir, "source.json");
      const act = active === "omitted ACT";
      const bytes = JSON.stringify(act ? [{ fingerprint: "0123456789abcdef", summary: "fix", judgeDisposition: "act" }] : { threads: [{ threadId: "PRRT_T1" }] });
      await writeFile(source, bytes);
      const workOrder = { role: "fixer", phase: "full", target: { repo: "owner/repo", pr: 17 }, headSha: head, outputRefs: [output], requiredReads: [{ kind: act ? "act-list" : "threads", path: source, sha256: createHash("sha256").update(bytes).digest("hex") }] };
      workOrder.authority = { sourceDigest: sha256Hex(JSON.parse(bytes)).slice(7) };
      const planPath = path.join(fixerDir, "fixer-emit-plan.json");
      const plan = { workOrder, workOrderDigest: workOrderDigest(workOrder), workOrderRef: `fixer:owner/repo#17:${head}:f1-0000abcd`, executionIdentity: "f1-0000abcd" };
      await writeFile(planPath, JSON.stringify(plan));
      const receipt = pullReceiptPath(path.join(repoRoot, "tmp"), plan.workOrderRef);
      await mkdir(path.dirname(receipt), { recursive: true });
      await writeFile(receipt, JSON.stringify({ ...plan, role: "fixer", pulledAt: new Date().toISOString(), subject: { planPath } }));
      if (receiptMtime) await utimes(receipt, receiptMtime, receiptMtime);
      if (active === "missing") await rm(output);
      else await writeFile(output, active === "malformed" ? "{" : JSON.stringify({ headSha: active === "stale" ? "b".repeat(40) : head, dispositions: [] }));
      const { buildLogPath } = await import("../../scripts/github/write-gate-findings-log.mjs");
      const logPath = buildLogPath({ repo: "owner/repo", pr: 17, gate: "fixer-disposition", headSha: head, tmpRoot: path.join(repoRoot, "tmp") });
      await mkdir(path.dirname(logPath), { recursive: true });
      await writeFile(logPath, JSON.stringify({ headSha: head, dispositions: [] }));
    }
    if (checkpoint) {
      const { buildLogPath } = await import("../../scripts/github/write-gate-findings-log.mjs");
      const logPath = path.join(repoRoot, buildLogPath({ repo: "owner/repo", pr: 17, gate: "fixer-disposition", headSha: FIXER_HEAD, tmpRoot: "tmp" }));
      await mkdir(path.dirname(logPath), { recursive: true });
      // A deferred entry needs no live evidence, so the recorded checkpoint is complete.
      await writeFile(logPath, JSON.stringify({ headSha: FIXER_HEAD, dispositions: [{ ...handoff.dispositions[0], disposition: checkpoint === "tackled" ? "tackled" : "deferred" }] }));
    }
    return await fn(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}
const FIXER_PR_VIEW = { assertArgs: PR_VIEW_ARGS, stdout: `${JSON.stringify({ headRefOid: FIXER_HEAD, isDraft: false, reviews: [] })}\n` };
const FIXER_REQUESTED = { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[],"teams":[]}\n' };

const PROCEED = (headRefOid) => [
  { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
  { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
  { assertArgs: PR_VIEW_ARGS, stdout: JSON.stringify({ headRefOid, isDraft: false, reviews: [] }) },
];

for (const [active, failure, opts] of [["missing", /result_missing/], ["empty", /PRRT_T1/], ["malformed", /not valid JSON/], ["stale", /not the observed head/], ["omitted ACT", /PRRT_ACT/], ["empty", /result_predates_pull/, { receiptMtime: new Date("2999-01-01T00:00:00Z") }]]) {
  test(`Copilot request proceeds with a warning for active full ${active} output (${failure.source})`, async () => {
    await withFixerHandoff(async (repoRoot) => {
      const headRefOid = "a".repeat(40);
      const extra = active === "omitted ACT" ? [
        { assertArgs: ["pr", "view", "17", "--json", "headRefOid,statusCheckRollup,baseRefName"], stdout: JSON.stringify({ headRefOid, statusCheckRollup: [], baseRefName: "main" }) },
        { assertArgs: GRAPHQL_ARGS, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "PRRT_ACT", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "<!-- dev-loops:finding 0123456789abcdef -->", authorAssociation: "OWNER", author: { login: "gate", __typename: "User" } }] } }] } } } } }) },
        { assertArgs: ["api", "user"], stdout: '{"login":"gate"}' },
      ] : [];
      const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [FIXER_REQUESTED, { assertArgs: PR_VIEW_ARGS, stdout: JSON.stringify({ headRefOid, isDraft: false, reviews: [] }) }, ...extra, ...PROCEED(headRefOid)], { repoRoot });
      assert.equal(result.status, "requested");
      assert.equal(result.nextAction, undefined);
      assert.match(result.fixerDispositionWarning.warning, failure);
      assert.equal(calls.some(isCopilotRequestCall), true);
    }, { active, ...opts });
  });
}

for (const [step, compare, reply] of [["commit_not_contained", "diverged", false], ["reply_missing", "ahead", false], ["not_resolved", "ahead", true]]) {
  test(`request-copilot-review proceeds with a ${step} warning for a tackled checkpoint`, async () => {
    await withFixerHandoff(async (repoRoot) => {
      const comments = reply ? [{ id: "c1", databaseId: 1, body: "Fixed in commit fed9876543fed9876543fed9876543fed9876543", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] : [];
      const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
        FIXER_REQUESTED,
        FIXER_PR_VIEW,
        { assertArgs: ["api", `repos/owner/repo/compare/fed9876543fed9876543fed9876543fed9876543...${FIXER_HEAD}`], stdout: JSON.stringify({ status: compare }) },
        { assertArgs: GRAPHQL_ARGS, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "PRRT_T1", isResolved: false, comments: { nodes: comments } }] } } } } }) },
        ...PROCEED(FIXER_HEAD),
      ], { repoRoot });
      assert.equal(result.status, "requested");
      assert.deepEqual(result.fixerDispositionWarning.incomplete.map((entry) => [entry.threadId, entry.failedStep]), [["PRRT_T1", step]]);
      assert.equal(calls.some(isCopilotRequestCall), true);
    }, { checkpoint: "tackled" });
  });
}

test("request-copilot-review proceeds with a not_verified warning while a delivered tackled fixer handoff has no checkpoint for the live head", async () => {
  await withFixerHandoff(async (repoRoot) => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [FIXER_REQUESTED, FIXER_PR_VIEW, ...PROCEED(FIXER_HEAD)], { repoRoot });
    assert.equal(result.status, "requested");
    assert.match(result.fixerDispositionWarning.warning, /PRRT_T1: not_verified/);
    assert.deepEqual(result.fixerDispositionWarning.incomplete.map((entry) => entry.failedStep), ["not_verified"]);
    assert.equal(calls.some(isCopilotRequestCall), true);
  });
});
test("request-copilot-review proceeds once the fixer-disposition checkpoint for the live head is complete", async () => {
  await withFixerHandoff(async (repoRoot) => {
    const { result, calls } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], [
      FIXER_REQUESTED,
      FIXER_PR_VIEW,
      { assertArgs: GRAPHQL_ARGS, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: REQUEST_COPILOT_ARGS, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n' },
      { assertArgs: REQUESTED_REVIEWERS_ARGS, stdout: '{"users":[{"login":"Copilot"}],"teams":[]}\n' },
      FIXER_PR_VIEW,
    ], { repoRoot });
    assert.equal(result.fixerDispositionWarning, undefined);
    assert.equal(calls.some(isCopilotRequestCall), true);
  }, { checkpoint: true });
});

test("checkForCopilotComments blocks a bare @copilot comment from a copilot-x account, which is not the sanctioned reviewer", async () => {
  const { runChild } = makeGhMock([
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments", "--paginate", "--jq", ".[]"],
        stdout: JSON.stringify({ id: 1002, body: "@copilot Please re-review this PR", user: { login: "copilot-x" } }) + "\n",
      },
    ], { repeatLastOnOverflow: true });

  const result = await checkForCopilotComments({ repo: "owner/repo", pr: 17 }, { runChild });

  assert.deepEqual(result.violationCommentIds, [1002]);
});

test("isCopilotReviewObservableViaGraphql does not treat a copilot-x review request or current-head review as the sanctioned reviewer", async () => {
  const payload = {
    data: { repository: { pullRequest: {
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: "Bot", login: "copilot-x" } }] },
      reviews: { nodes: [{ author: { login: "copilot-x" }, commit: { oid: "abc123" } }] },
    } } },
  };
  const runChild = async () => ({ code: 0, stdout: JSON.stringify(payload), stderr: "" });
  const observable = await isCopilotReviewObservableViaGraphql({ repo: "owner/repo", pr: 17, headSha: "abc123" }, { runChild });
  assert.equal(observable, false);
});

const UNOBSERVABLE_HEAD = "a".repeat(40);

function neverObservableEntries() {
  const head = UNOBSERVABLE_HEAD;
  const emptyRequestedReviewersEntry = {
    assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
    stdout: '{"users":[],"teams":[]}\n',
  };
  const emptyReviewsEntry = {
    assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup"],
    stdout: `{"headRefOid":"${head}","reviews":[]}\n`,
  };
  const entries = [
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
    {
      assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]"],
      stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}\n',
    },
    emptyRequestedReviewersEntry,
    emptyReviewsEntry,
    GRAPHQL_NOT_OBSERVED_ENTRY,
    emptyRequestedReviewersEntry, emptyReviewsEntry,
    emptyRequestedReviewersEntry, emptyReviewsEntry,
    emptyRequestedReviewersEntry, emptyReviewsEntry,
  ];
  return entries;
}

test("a request POSTed but never observable records one unobservable request for the head", async () => {
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "request-unobservable-"));
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], neverObservableEntries(), { delayImpl: async () => {}, checkpointDir });
  assert.equal(result.status, "requested");
  assert.match(result.detail, /not yet observable/);
  const record = JSON.parse(await readFile(path.join(checkpointDir, "unobservable-review-requests.json"), "utf8"));
  assert.deepEqual([record.headSha, record.unobservableRequests], [UNOBSERVABLE_HEAD, 1]);
});

test("a second unobservable request on the same head returns copilot_unavailable", async () => {
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "request-unobservable-"));
  const opts = { delayImpl: async () => {}, checkpointDir };
  const first = await runInProcess(["--repo", "owner/repo", "--pr", "17"], neverObservableEntries(), opts);
  assert.equal(first.result.status, "requested");
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], neverObservableEntries(), opts);
  assert.equal(result.ok, true);
  assert.equal(result.status, "copilot_unavailable");
  assert.match(result.detail, /request_not_observable: 2 /);
  assert.match(result.detail, /pre_approval_gate/);
});

test("a failed unobservable-request record write keeps status requested and adds a warning", async () => {
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "request-unobservable-"));
  // A directory at the record path makes the write fail for every user, root included.
  await mkdir(path.join(checkpointDir, "unobservable-review-requests.json", "keep"), { recursive: true });
  const { result } = await runInProcess(["--repo", "owner/repo", "--pr", "17"], neverObservableEntries(), { delayImpl: async () => {}, checkpointDir });
  assert.equal(result.status, "requested");
  assert.match(result.warning, /could not record the unobservable request/);
});
