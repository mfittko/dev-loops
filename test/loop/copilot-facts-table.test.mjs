// The Copilot facts that the loop-state command, the hand-off, the request command and the gate detector read,
// per readable, unreadable and refused input: exit code, structured result and the order of the GitHub writes.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { runCli as loopState } from "../../scripts/loop/detect-copilot-loop-state.mts";
import { runCli as handoff } from "../../scripts/loop/copilot-pr-handoff.mts";
import { runCli as requestReview } from "../../scripts/github/request-copilot-review.mts";
import { main as detectGate } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { runConductorMonitor } from "../../scripts/loop/conductor-monitor.mts";
import { readCopilotFacts } from "../../scripts/loop/_copilot-loop-snapshot.mts";
import { NOT_READ } from "@dev-loops/core/loop/pr-gate-coordination";
import { buildSnapshotFromPrFacts } from "@dev-loops/core/loop/copilot-loop-state";
import { captureStream, initGitFixture, resolverTestEnv, runGitFixture, useGhBridge } from "../_helpers.mjs";

const HEAD = "3f8a1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const OLD_HEAD = "0".repeat(40);
const COPILOT = "copilot-pull-request-reviewer[bot]";

let root;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "copilot-facts-"));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

const review = (commit, day, body = "### 🟢 Approval recommended") => ({
  id: `PRR_${day}`, author: { login: COPILOT }, state: "COMMENTED", commit: { oid: commit }, body, submittedAt: `2026-01-0${day}T00:00:00Z`,
});
const thread = (body) => ({
  id: "T1", isResolved: false, isOutdated: false, path: "src/a.mjs",
  comments: { pageInfo: { hasNextPage: false }, nodes: [{ id: "C1", author: { login: COPILOT }, body, createdAt: "2026-01-04T00:00:00Z", pullRequestReview: { id: "PRR_4" } }] },
});

// One fake GitHub for every command: each read answers from the row, and each write is recorded.
function fakeGh({ reviews = [review(OLD_HEAD, 1)], threads = [], files = ["src/a.mjs"], checkRuns = [], unreadable = false, draftGateHead = HEAD, ciUnreadable = false, commentsUnreadable = false, firstFileReadFails = false, laterGateReadsFail = false, compareFiles = [{ filename: "src/a.mjs", status: "modified" }] }, writes) {
  let fileReads = 0;
  let gateReads = 0;
  const draftGate = {
    id: 21, user: { login: "fixture-maintainer", type: "User" }, author_association: "MEMBER", html_url: "https://example.test/comment/21",
    created_at: "2026-01-03T00:00:00Z", updated_at: "2026-01-03T00:00:00Z",
    body: ["Gate review: draft_gate", `Reviewed head SHA: ${draftGateHead}`, "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
  };
  const ok = (value) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
  const view = {
    number: 5, state: "OPEN", isDraft: false, title: "feat: x", body: "", headRefOid: HEAD, headRefName: "feat-x", baseRefName: "main", baseRefOid: OLD_HEAD,
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", closingIssuesReferences: [], reviews,
    statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
    files: files.map((file) => ({ path: file, additions: 1, deletions: 0 })),
  };
  return async (command, args = []) => {
    if (command === "git") return ok("");
    const line = args.join(" ");
    if (args.some((arg) => ["POST", "PATCH", "PUT", "DELETE"].includes(arg))) {
      writes.push(line.split(" -f ")[0]);
      return ok({ requested_reviewers: [{ login: COPILOT }] });
    }
    if (args[1] === "graphql") {
      if (line.includes("reviewThreads")) {
        if (unreadable) return { code: 1, stdout: "", stderr: "HTTP 502" };
        return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
      }
      return ok({ data: { repository: { pullRequest: { reviewRequests: { nodes: writes.length ? [{ requestedReviewer: { login: COPILOT } }] : [] }, reviews: { nodes: [] } } } } });
    }
    if (line.includes("requested_reviewers")) return ok({ users: writes.length ? [{ login: "Copilot" }] : [], teams: [] });
    const failed = { code: 1, stdout: "", stderr: "HTTP 502" };
    if ((ciUnreadable && (line.includes("/check-runs") || line.includes("/status"))) || (commentsUnreadable && /issues\/5\/comments/.test(line))) return failed;
    if (laterGateReadsFail && /issues\/5\/comments\?per_page=100/.test(line) && gateReads++ > 0) return failed;
    // `gh pr view --json files` stops at 100 files; the paged read (`pr diff` here) lists them all.
    if (args[0] === "pr" && args[1] === "view" && args.includes(".files[].path")) return ok(files.slice(0, 100).join("\n"));
    if (args[0] === "pr" && args[1] === "view") return ok(view);
    if (args[0] === "pr" && args[1] === "diff") return firstFileReadFails && fileReads++ === 0 ? failed : ok(files.join("\n"));
    if (args[0] === "pr" && args[1] === "list") return ok([{ number: 5, title: "feat: x", url: "https://example.test/5", isDraft: false, headRefName: "feat-x", author: { login: "fixture-maintainer" } }]);
    if (args[0] === "api" && args[1] === "user") return ok(args.includes("--jq") ? "dev-loops-gate" : { login: "dev-loops-gate" });
    if (line.includes("/check-runs")) return ok(args.includes("--slurp") ? [{ total_count: checkRuns.length, check_runs: checkRuns }] : { total_count: checkRuns.length, check_runs: checkRuns });
    if (line.includes("/check-suites")) return ok(args.includes("--slurp") ? [{ total_count: 0, check_suites: [] }] : { total_count: 0, check_suites: [] });
    if (line.includes("/status")) return ok(args.includes("--slurp") ? [{ state: "pending", total_count: 0, statuses: [] }] : { state: "pending", total_count: 0, statuses: [] });
    if (line.includes("/compare/")) return ok({ status: "ahead", files: compareFiles });
    if (/issues\/5\/comments/.test(line)) return ok(args.includes("--slurp") ? [[draftGate]] : [draftGate]);
    if (args.includes("--slurp")) return ok([[]]);
    if (line.includes("/timeline")) return ok("");
    return ok([]);
  };
}

const COMMANDS = {
  "loop-state": { run: loopState, argv: [], pick: (o) => [o.state, o.snapshot.ciStatus, o.snapshot.lastCopilotRoundMaxSignal, o.snapshot.copilotReviewRoundCount] },
  handoff: { run: handoff, argv: [], pick: (o) => [o.action, o.state, o.snapshot.ciStatus, o.snapshot.lastCopilotRoundMaxSignal, o.snapshot.copilotReviewRoundCount, o.reviewRequestStatus ?? null] },
  request: { run: requestReview, argv: [], pick: (o) => [o.status, o.completedRounds ?? null] },
  detector: { run: detectGate, argv: [], pick: (o) => [o.nextAction, o.gateBoundary, o.lifecycleState] },
};

async function observe(name, row, extraArgv = []) {
  const cwd = await mkdtemp(path.join(root, "repo-"));
  // The comment-trust config reads the default branch of the checkout.
  initGitFixture(cwd, { remote: "git@github.com:owner/repo.git", branch: "main" });
  runGitFixture(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  runGitFixture(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  await writeFile(path.join(cwd, ".devloops"), `version: 1\nrefinement:\n  maxCopilotRounds: ${row.cap ?? 5}\n${row.lowSignal ? "  lowSignal:\n    enabled: true\n    roundThreshold: 1\n    maxComments: 2\n" : ""}`);
  const writes = [];
  const runChild = useGhBridge(fakeGh(row, writes));
  const stdout = captureStream();
  const stderr = captureStream();
  const env = { ...resolverTestEnv(), DEVLOOPS_RUN_ID: "", GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1" };
  const { run, pick } = COMMANDS[name];
  const previousCwd = process.cwd();
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  process.chdir(cwd);
  try {
    await run(["--repo", row.repo ?? "owner/repo", "--pr", "5", ...extraArgv], { stdout, stderr, env, runChild, repoRoot: cwd, delayImpl: async () => {}, loadTrustConfig: () => {} });
    const code = process.exitCode;
    const result = code === 0 ? pick(JSON.parse(stdout.get())) : JSON.parse(stderr.get()).error.split("\n")[0];
    return [code, result, writes];
  } finally {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode ?? 0;
  }
}

const ERROR_BODY = "Copilot encountered an error and was unable to review this pull request.";
const HIGH_THREAD =[{ ...thread("**Severity: high** this corrupts data"), isResolved: true }];
const FAILED_RUN = [{ name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" } }];
const PASSED_RUN = [{ name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" } }];
const HIGH_SIGNAL = { lowSignal: true, reviews: [review(OLD_HEAD, 1), review(OLD_HEAD, 2), review(HEAD, 4)], threads: HIGH_THREAD };
const ROWS = {
  readable: {},
  unreadable: { unreadable: true },
  refused: { repo: "not-a-slug" },
  "high signal in the last round": HIGH_SIGNAL,
  "high signal in the last round, passing second CI read": { ...HIGH_SIGNAL, checkRuns: PASSED_RUN },
  "failed run that the rollup does not show": { checkRuns: FAILED_RUN },
  "internal-only files": { files: ["scripts/a.mjs"], reviews: [] },
  "draft gate passed again after a review": { draftGateHead: OLD_HEAD, cap: 2, reviews: [review(OLD_HEAD, 1), review(OLD_HEAD, 2), review(OLD_HEAD, 4)] },
  "failed run behind a clean review of the head": { checkRuns: FAILED_RUN, reviews: [review(OLD_HEAD, 1), review(HEAD, 2)] },
  "draft gate passed again before the clean review of the head": { draftGateHead: OLD_HEAD, cap: 2, checkRuns: PASSED_RUN, reviews: [review(OLD_HEAD, 1), review(OLD_HEAD, 2), review(HEAD, 4)] },
  "body finding before the round reset": { draftGateHead: OLD_HEAD, checkRuns: PASSED_RUN, reviews: [review(HEAD, 2, "### 🟡 Changes recommended")] },
  "second CI read fails": { ciUnreadable: true, reviews: [review(OLD_HEAD, 1), review(HEAD, 2)] },
  "two error reviews before the round reset": { draftGateHead: OLD_HEAD, checkRuns: PASSED_RUN, reviews: [review(HEAD, 1, ERROR_BODY), review(HEAD, 2, ERROR_BODY)] },
  "internal-only change after the round cap": {
    files: ["scripts/a.mjs"], cap: 1, checkRuns: PASSED_RUN, reviews: [review(OLD_HEAD, 1, "### 🟡 Changes recommended")],
    compareFiles: [{ filename: "scripts/a.mjs", status: "modified", additions: 20, deletions: 0, changes: 20, patch: `@@ -0,0 +1,20 @@\n${"+const a = 1;\n".repeat(20)}` }],
  },
};

const POST = ["api repos/owner/repo/pulls/5/requested_reviewers -X POST"];
const REFUSED = [1, "--repo must match <owner/name>", []];
const THREADS_UNREADABLE = [1, "Could not determine review-thread state: HTTP 502", []];
const APPROVAL = [0, ["run_pre_approval_gate", "pre_approval_gate_needed", "ready_to_rerequest_review"], []];
const SUPPRESSED = [0, ["suppressed_post_convergence", null], []];
const REQUESTED = [0, ["requested", null], POST];
// The fake lists no check run, so the second CI read gives "none" where the rollup shows success.
const WAITS_FOR_CI = [0, ["wait_for_ci", "post_draft_external_review", "waiting_for_ci"], []];

// The rows after `refused` are the cases where one command read a fact that another did not.
const EXPECTED = {
  readable: {
    "loop-state": [0, ["waiting_for_ci", "none", null, 1], []],
    handoff: [0, ["stop", "waiting_for_ci", "none", null, 1, null], []],
    request: SUPPRESSED,
    detector: WAITS_FOR_CI,
  },
  unreadable: {
    "loop-state": THREADS_UNREADABLE,
    handoff: THREADS_UNREADABLE,
    request: REQUESTED,
    detector: [1, "HTTP 502", []],
  },
  refused: { "loop-state": REFUSED, handoff: REFUSED, request: REFUSED, detector: REFUSED },
  "high signal in the last round": {
    "loop-state": [0, ["waiting_for_ci", "none", "high", 3], []],
    handoff: [0, ["stop", "waiting_for_ci", "none", "high", 3, null], []],
    request: REQUESTED,
    detector: WAITS_FOR_CI,
  },
  "high signal in the last round, passing second CI read": {
    "loop-state": [0, ["ready_to_rerequest_review", "success", "high", 3], []],
    handoff: [0, ["stop", "ready_to_rerequest_review", "success", "high", 3, null], []],
    request: [0, ["suppressed_same_head_clean", null], []],
    detector: [0, ["request_copilot_review", "post_draft_external_review", "ready_to_rerequest_review"], []],
  },
  "failed run that the rollup does not show": {
    "loop-state": [0, ["blocked_needs_user_decision", "failure", null, 1], []],
    handoff: [0, ["stop", "blocked_needs_user_decision", "failure", null, 1, null], []],
    request: SUPPRESSED,
    detector: [0, ["report_blocked", "blocked", "blocked_needs_user_decision"], []],
  },
  "internal-only files": {
    "loop-state": [0, ["pr_ready_no_feedback", "success", null, 0], []],
    handoff: [0, ["fix", "internal_tooling_direct_gate", "success", null, 0, null], []],
    request: [0, ["suppressed_internal_only", null], []],
    detector: [0, ["run_pre_approval_gate", "pre_approval_gate_needed", "pr_ready_no_feedback"], []],
  },
  "draft gate passed again after a review": {
    "loop-state": [0, ["waiting_for_ci", "none", null, 1], []],
    handoff: [0, ["stop", "waiting_for_ci", "none", null, 1, null], []],
    request: SUPPRESSED,
    detector: WAITS_FOR_CI,
  },
  "failed run behind a clean review of the head": {
    "loop-state": [0, ["blocked_needs_user_decision", "failure", null, 2], []],
    handoff: [0, ["stop", "blocked_needs_user_decision", "failure", null, 2, null], []],
    // Before the second CI read: suppressed_same_head_clean.
    request: REQUESTED,
    // Before: request_copilot_review.
    detector: [0, ["report_blocked", "blocked", "blocked_needs_user_decision"], []],
  },
  "draft gate passed again before the clean review of the head": {
    // Before the round reset: round_cap_clean_fallback with 3 rounds.
    "loop-state": [0, ["ready_to_rerequest_review", "success", null, 1], []],
    handoff: [0, ["stop", "ready_to_rerequest_review", "success", null, 1, null], []],
    // Before: requested.
    request: [0, ["suppressed_same_head_clean", null], []],
    detector: [0, ["request_copilot_review", "post_draft_external_review", "ready_to_rerequest_review"], []],
  },
  "body finding before the round reset": {
    // Before the round reset: unresolved_feedback_present.
    "loop-state": [0, ["ready_to_rerequest_review", "success", null, 0], []],
    handoff: [0, ["watch", "waiting_for_copilot_review", "success", null, 0, "requested"], POST],
    request: REQUESTED,
    detector: [0, ["rerequest_copilot_review", "post_draft_external_review", "ready_to_rerequest_review"], []],
  },
  // The request command and the detector keep the rollup status; the loop state reads no status.
  "second CI read fails": {
    "loop-state": [0, ["waiting_for_ci", "none", null, 2], []],
    handoff: [0, ["stop", "waiting_for_ci", "none", null, 2, null], []],
    request: [0, ["suppressed_same_head_clean", null], []],
    detector: [0, ["request_copilot_review", "post_draft_external_review", "ready_to_rerequest_review"], []],
  },
  "two error reviews before the round reset": {
    // Before the round reset of the error count: blocked_needs_user_decision.
    "loop-state": [0, ["ready_to_rerequest_review", "success", null, 0], []],
    handoff: [0, ["watch", "waiting_for_copilot_review", "success", null, 0, "requested"], POST],
    request: REQUESTED,
    detector: [0, ["rerequest_copilot_review", "post_draft_external_review", "ready_to_rerequest_review"], []],
  },
  "internal-only change after the round cap": {
    "loop-state": [0, ["round_cap_reached", "success", null, 1], []],
    // Before the internal-only read at the cap: the hand-off reopened the cycle and requested.
    handoff: [0, ["stop", "round_cap_reached", "success", null, 1, null], []],
    request: [0, ["round_cap_reached", 1], []],
    detector: [0, ["run_pre_approval_gate", "pre_approval_gate_needed", "round_cap_clean_fallback"], []],
  },
};

// The file read of the hand-off fails, and the read of the request command succeeds.
const INTERNAL_UNREAD_BY_HANDOFF = { files: ["scripts/a.mjs"], reviews: [], firstFileReadFails: true };

test("a file after the first 100 keeps the Copilot review in the hand-off, the request command and the detector", async () => {
  const row = { reviews: [], files: [...Array.from({ length: 100 }, (_, i) => `scripts/f${i}.mjs`), "src/a.mjs"] };
  assert.deepEqual(await observe("handoff", row), [0, ["watch", "waiting_for_copilot_review", "success", null, 0, "requested"], POST]);
  assert.deepEqual(await observe("request", row), REQUESTED);
  assert.deepEqual(await observe("detector", row), [0, ["request_copilot_review", "post_draft_external_review", "pr_ready_no_feedback"], []]);
});

test("the request command reads the round reset once, so a later failed gate read changes nothing", async () => {
  const row = { ...ROWS["draft gate passed again before the clean review of the head"], laterGateReadsFail: true };
  assert.deepEqual(await observe("request", row), [0, ["suppressed_same_head_clean", null], []]);
});

test("the hand-off routes a suppressed_internal_only request to the direct gate", async () => {
  assert.deepEqual(await observe("handoff", INTERNAL_UNREAD_BY_HANDOFF),
    [0, ["fix", "internal_tooling_direct_gate", "success", null, 0, "suppressed_internal_only"], []]);
});

test("a --watch-status readback of internal-only files advises no request", async () => {
  assert.deepEqual(await observe("handoff", { files: ["scripts/a.mjs"], reviews: [] }, ["--watch-status", "changed"]),
    [0, ["fix", "internal_tooling_direct_gate", "success", null, 0, null], []]);
});

test("the queue monitor applies the round reset", async () => {
  const row = ROWS["draft gate passed again after a review"];
  const runChild = useGhBridge(fakeGh(row, []));
  const result = await runConductorMonitor({ repo: "owner/repo" }, { runChild, repoRoot: root, env: { ...resolverTestEnv(), GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1" } });
  assert.equal(result.prs[0].snapshot.copilotReviewRoundCount, 1);
});

test("a failed gate-comment read keeps the raw round count", async () => {
  const row = { ...ROWS["draft gate passed again after a review"], commentsUnreadable: true };
  const runChild = useGhBridge(fakeGh(row, []));
  const prData = { headRefOid: HEAD, state: "OPEN", reviews: row.reviews };
  const { facts } = await readCopilotFacts({ repo: "owner/repo", pr: 5, prData }, {}, { env: process.env, ghCommand: "gh", runChild, cwd: root });
  assert.equal(facts.copilotReviewRoundCount, 3);
});

test("a request record that the caller does not read is a value of its own and false in the snapshot", async () => {
  const runChild = useGhBridge(fakeGh({}, []));
  const prData = { headRefOid: HEAD, state: "OPEN", reviews: [review(HEAD, 1)] };
  const { facts } = await readCopilotFacts({ repo: "owner/repo", pr: 5, prData }, {}, { env: process.env, ghCommand: "gh", runChild, cwd: root });
  assert.equal(facts.copilotRequestNotObservable, NOT_READ);
  assert.equal(buildSnapshotFromPrFacts(facts).copilotRequestNotObservable, false);
});

test.each(Object.keys(ROWS).flatMap((row) => Object.keys(COMMANDS).map((command) => [command, row])))("%s: %s", async (command, row) => {
  assert.deepEqual(await observe(command, ROWS[row]), EXPECTED[row][command]);
});
