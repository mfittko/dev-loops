import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";
import { runNode as runNodeHelper, useGhBridge, writeGhStub as writeGhStubHelper } from "../_helpers.mjs";

import { DEFAULT_POLL_INTERVAL_MS } from "@dev-loops/core/loop/policy-constants";
import { buildAttemptBudget, buildPollDelayMs, formatProbeConcise, parseWatchCliArgs, runCli, watchCopilotReview } from "../../scripts/github/probe-copilot-review.mts";

const scriptPath = path.resolve("scripts/github/probe-copilot-review.mts");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

function createThread(commentId, login, body, type = "User") {
  return {
    id: `t-${commentId}`,
    isResolved: false,
    comments: {
      nodes: [
        {
          id: commentId,
          body,
          author: {
            login,
            __typename: type,
            isBot: type === "Bot",
          },
        },
      ],
    },
  };
}

function createReview(id, login, body, type = "User") {
  return {
    id,
    body,
    author: {
      login,
      __typename: type,
      isBot: type === "Bot",
    },
  };
}

function createIssueComment(id, login, body, type = "User") {
  return {
    id,
    body,
    author: {
      login,
      __typename: type,
      isBot: type === "Bot",
    },
  };
}

function createActivityPayload({ threads = [], reviews = [], issueComments = [] } = {}) {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { nodes: threads },
          reviews: { nodes: reviews },
          comments: { nodes: issueComments },
        },
      },
    },
  };
}

// One activity read is two gh calls: the activity query, then the review-thread query.
const activityRead = (payload) => Array(2).fill({ stdout: JSON.stringify(payload) + "\n" });

async function writeGhStub(tempDir, entries) {
  const { env } = await writeGhStubHelper(tempDir, entries, { repeatLastOnOverflow: true });
  return env;
}


test("buildAttemptBudget rounds up non-divisible timeout windows", () => {
  assert.equal(buildAttemptBudget(0, 60_000), 1);
  assert.equal(buildAttemptBudget(250, 100), 3);
  assert.equal(buildAttemptBudget(200, 100), 2);
});

test("buildPollDelayMs schedules polls on the requested watch timeline", () => {
  assert.equal(buildPollDelayMs(1_000, 250, 100, 1, 1_000), 100);
  assert.equal(buildPollDelayMs(1_000, 250, 100, 3, 1_200), 50);
  assert.equal(buildPollDelayMs(1_000, 250, 100, 3, 1_260), 0);
});

test("probe-copilot-review returns idle for a zero-timeout no-change check", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-idle-"));
  const baseline = createActivityPayload();
  try {
    const env = await writeGhStub(tempDir, [{ stdout: JSON.stringify(baseline) + "\n" }]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 5000, timeoutMs: 0 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "idle");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review --timeout 0 returns idle via the CLI (restored #1087)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-cli-idle-"));
  const baseline = createActivityPayload();
  try {
    const env = await writeGhStub(tempDir, [{ stdout: JSON.stringify(baseline) + "\n" }]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--timeout", "0"], { env });
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).status, "idle");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review returns no_review_pending at once (zero poll delay) when no Copilot review can arrive", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-no-review-pending-"));
  const emptyActivity = createActivityPayload();
  try {
    // Strict (no repeat-on-overflow): a 7th gh call (a third activity read)
    // would starve this stub and fail the test, proving none occurred.
    const { env } = await writeGhStubHelper(tempDir, [
      ...activityRead(emptyActivity), // baseline
      { stdout: JSON.stringify({ headRefOid: "f".repeat(40), reviews: [] }) + "\n" }, // request-status head/review read
      { stdout: JSON.stringify({ users: [], teams: [] }) + "\n" }, // request-status requested_reviewers read: none outstanding
      ...activityRead(emptyActivity), // activity read (no delay before it): no change
    ]);
    let clock = 0;
    const delayImpl = async (ms) => { clock += ms; };
    const now = () => clock;
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 10, timeoutMs: 1_000 }, { env, ghCommand: "gh", delayImpl, now });
    assert.equal(result.status, "no_review_pending");
    assert.equal(result.attempts, 1);
    // Zero poll delay: the request-status check runs before any wait, so a
    // settled request returns at once with no clock advance.
    assert.equal(clock, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review still watches and returns changed or timeout with an outstanding Copilot request", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-outstanding-request-"));
  const emptyActivity = createActivityPayload();
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(emptyActivity), // baseline
      { stdout: JSON.stringify({ headRefOid: "f".repeat(40), reviews: [] }) + "\n" }, // request-status head/review read
      { stdout: JSON.stringify({ users: [{ login: "copilot-pull-request-reviewer[bot]" }], teams: [] }) + "\n" }, // outstanding request
      { stdout: JSON.stringify(emptyActivity) + "\n" }, // activity reads (repeated for each poll): no change
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 10, timeoutMs: 25 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.equal(result.attempts, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review keeps watching to timeout when the request-status read fails (fail-closed)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-request-status-failure-"));
  const emptyActivity = createActivityPayload();
  try {
    // A non-zero gh exit on the request-status head/review read must not be
    // treated as "no review can arrive": resolveNoReviewCanArrive swallows
    // the failure and returns false, so the watch keeps polling to timeout.
    const env = await writeGhStub(tempDir, [
      ...activityRead(emptyActivity), // baseline
      { stdout: "", exitCode: 1 }, // request-status head/review read: fails
      { stdout: JSON.stringify(emptyActivity) + "\n" }, // activity reads (repeated for each poll): no change
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 10, timeoutMs: 25 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.equal(result.attempts, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review returns timeout after bounded polling with no fresh Copilot activity", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-timeout-"));
  try {
    const payload = createActivityPayload();
    const env = await writeGhStub(tempDir, [
      ...activityRead(payload),
      ...activityRead(payload),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 10, timeoutMs: 25 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.equal(result.attempts, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review returns changed for fresh Copilot review-thread comments", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-thread-"));
  const baseline = createActivityPayload({ threads: [createThread("c-1", "reviewer", "Please add a test.")] });
  const changed = createActivityPayload({
    threads: [
      createThread("c-1", "reviewer", "Please add a test."),
      createThread("c-2", "copilot-pull-request-reviewer[bot]", "Automated Copilot review feedback.", "Bot"),
    ],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 5 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "changed");
    assert.equal(result.newComments.length, 1);
    assert.equal(result.newComments[0].id, "c-2");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review returns changed for fresh Copilot review summaries", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-probe-copilot-review-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({
    reviews: [createReview("r-1", "copilot-pull-request-reviewer[bot]", "Automated Copilot summary.", "Bot")],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 5 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "changed");
    assert.equal(result.newReviews.length, 1);
    assert.equal(result.newReviews[0].id, "r-1");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review returns changed for fresh Copilot issue comments", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-issue-comment-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({
    issueComments: [createIssueComment("i-1", "Copilot", "Fresh Copilot issue comment.", "Bot")],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 5 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "changed");
    assert.equal(result.newIssueComments.length, 1);
    assert.equal(result.newIssueComments[0].id, "i-1");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review ignores fresh non-Copilot activity", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-ignore-non-copilot-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({
    threads: [createThread("c-1", "reviewer", "Please add a test."), createThread("c-2", "maintainer", "I will handle this comment.")],
    reviews: [createReview("r-1", "maintainer", "Human review summary.")],
    issueComments: [createIssueComment("i-1", "maintainer", "Human issue comment.")],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 1 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.equal(result.attempts, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review ignores lookalike non-Copilot logins", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-lookalike-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({
    threads: [createThread("c-1", "reviewer", "Please add a test."), createThread("c-2", "my-copilot-helper", "This should not count as Copilot.")],
    reviews: [createReview("r-1", "my-copilot-helper", "Still not Copilot.")],
    issueComments: [createIssueComment("i-1", "my-copilot-helper", "Still not Copilot.")],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 1 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.equal(result.attempts, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review excludes untrusted Copilot-named review and conversation text from the concise output", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-trust-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({
    reviews: [
      createReview("r-1", "copilot-x", "INJECTED review text", "User"),
      createReview("r-2", "copilot-pull-request-reviewer", "TRUSTED review text", "Bot"),
    ],
    issueComments: [{ ...createIssueComment("i-1", "Copilot", "INJECTED comment text", "User"), authorAssociation: "NONE" }],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 1000 }, { env, ghCommand: "gh" });
    const text = formatProbeConcise(result);
    assert.match(text, /TRUSTED review text/);
    assert.doesNotMatch(text, /INJECTED/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review capped call returns pending, the re-issue keeps the baseline ids, and --concise prints the pending outcome", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-pending-"));
  const resumeDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-resume-"));
  const bot = "copilot-pull-request-reviewer";
  const quiet = createActivityPayload({ reviews: [createReview("r-1", bot, "first", "Bot")] });
  const later = createActivityPayload({ reviews: [createReview("r-1", bot, "first", "Bot"), createReview("r-2", bot, "second", "Bot")] });
  const sink = () => { let text = ""; return { write: (c) => { text += c; return true; }, text: () => text }; };
  const deps = (env) => { let clock = 0; return { env, ghCommand: "gh", delayImpl: async (ms) => { clock += ms; }, now: () => clock }; };
  try {
    const env = await writeGhStub(tempDir, [{ stdout: JSON.stringify(quiet) + "\n" }]);
    const stdout = sink();
    const firstDeps = deps(env);
    await runCli(["--repo", "owner/repo", "--pr", "17", "--timeout", "600"], { stdout, ...firstDeps });
    // The first call stops at the per-call cap, not at the requested 600 s.
    assert.ok(firstDeps.now() <= 170_000 + DEFAULT_POLL_INTERVAL_MS, `elapsed ${firstDeps.now()} ms`);
    const first = JSON.parse(stdout.text());
    assert.equal(first.status, "timeout");
    assert.equal(first.outcome, "pending");
    assert.equal(first.remainingTimeoutSeconds, 430);
    assert.match(first.reissue, /^dev-loops-run --repo-root \S+ scripts\/github\/probe-copilot-review\.mjs --repo owner\/repo --pr 17 --baseline-ids '\{.*"r-1".*\}' --timeout 430$/);
    const concise = sink();
    await runCli(["--repo", "owner/repo", "--pr", "17", "--timeout", "600", "--concise"], { stdout: concise, ...deps(env) });
    assert.match(concise.text(), /outcome:\s+pending \(430 s left\)/);
    assert.match(concise.text(), /reissue:\s+dev-loops-run --repo-root \S+ scripts\/github\/probe-copilot-review\.mjs/);
    // Activity between the calls is reported, not absorbed into a fresh baseline.
    // A real POSIX word split of the reissue tail: the quoted --baseline-ids JSON must survive as one argument.
    const tail = first.reissue.split(" ").slice(4).join(" ");
    const split = spawnSync("sh", ["-c", 'eval "set -- $1"; printf "%s\\0" "$@"', "_", tail], { encoding: "utf8" });
    const resumed = split.stdout.split("\0").slice(0, -1);
    assert.equal(resumed.length, 8);
    const env2 = await writeGhStub(resumeDir, [{ stdout: JSON.stringify(later) + "\n" }]);
    const second = sink();
    await runCli(resumed, { stdout: second, ...deps(env2) });
    const changed = JSON.parse(second.text());
    assert.equal(changed.status, "changed");
    assert.deepEqual(changed.newReviews.map((r) => r.id), ["r-2"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await rm(resumeDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review ignores an untrusted copilot-x review-thread comment as fresh Copilot activity", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-thread-trust-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({ threads: [createThread("c-1", "copilot-x", "INJECTED thread text", "User")] });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 1 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.deepEqual(result.newComments, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review ignores a trusted (MEMBER) copilot-x review, issue comment and thread comment", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-x-member-"));
  const baseline = createActivityPayload();
  const thread = createThread("c-1", "copilot-x", "LOOKALIKE thread text", "User");
  thread.comments.nodes[0].authorAssociation = "MEMBER";
  const changed = createActivityPayload({
    threads: [thread],
    reviews: [{ ...createReview("r-1", "copilot-x", "LOOKALIKE review text", "User"), authorAssociation: "MEMBER" }],
    issueComments: [{ ...createIssueComment("i-1", "copilot-x", "LOOKALIKE comment text", "User"), authorAssociation: "MEMBER" }],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 1 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.deepEqual(result.newReviews, []);
    assert.deepEqual(result.newIssueComments, []);
    assert.deepEqual(result.newComments, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review drops a Copilot-login User thread comment and a sanctioned-login User review as untrusted", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-copilot-user-type-"));
  const baseline = createActivityPayload();
  const changed = createActivityPayload({
    threads: [createThread("c-1", "Copilot", "INJECTED thread text", "User")],
    reviews: [createReview("r-1", "copilot-pull-request-reviewer", "INJECTED review text", "User")],
  });
  try {
    const env = await writeGhStub(tempDir, [
      ...activityRead(baseline),
      ...activityRead(changed),
    ]);
    const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 1 }, { env, ghCommand: "gh" });
    assert.equal(result.status, "timeout");
    assert.deepEqual(result.newComments, []);
    assert.deepEqual(result.newReviews, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("probe-copilot-review rejects malformed arguments deterministically", async () => {
  const missingPr = await runNode(["--repo", "owner/repo"]);
  assert.equal(missingPr.code, 1);
  assert.match(JSON.parse(missingPr.stderr).error, /requires both --repo/i);
  const invalidTimeout = await runNode(["--repo", "owner/repo", "--pr", "17", "--timeout", "-1"]);
  assert.equal(invalidTimeout.code, 1);
  assert.match(JSON.parse(invalidTimeout.stderr).error, /--timeout must be a non-negative number of seconds/);
  const invalidInterval = await runNode(["--repo", "owner/repo", "--pr", "17", "--poll-interval-ms", "0"]);
  assert.equal(invalidInterval.code, 1);
  assert.match(JSON.parse(invalidInterval.stderr).error, /--poll-interval-ms has been removed/);
});

test("probe-copilot-review --help prints usage and exits 0", async () => {
  const helpLong = await runNode(["--help"]);
  assert.equal(helpLong.code, 0);
  assert.equal(helpLong.stderr, "");
  assert(helpLong.stdout.includes("probe-copilot-review.mjs"), `expected script name in help, got: ${helpLong.stdout}`);
  assert(helpLong.stdout.includes("--repo"), `expected --repo in help`);
  assert(helpLong.stdout.includes("--pr"), `expected --pr in help`);
  assert(!helpLong.stdout.includes("--poll-interval-ms"), `expected no --poll-interval-ms in help`);
  assert(helpLong.stdout.includes("--timeout <seconds>"), `expected --timeout in help`);

  const helpShort = await runNode(["-h"]);
  assert.equal(helpShort.code, 0);
  assert.equal(helpShort.stderr, "");
  assert.equal(helpShort.stdout, helpLong.stdout);
});

test("probe-copilot-review --baseline-ids fails closed on {} and on non-JSON input", () => {
  const base = ["--repo", "owner/repo", "--pr", "17"];
  const bads = ["{}", "not json",
    '{"reviewThreadComments":[],"reviews":[{"id":"r-1"}],"issueComments":[]}',
    '{"reviewThreadComments":[null],"reviews":[],"issueComments":[]}',
    '{"reviewThreadComments":[""],"reviews":[],"issueComments":[]}'];
  assert.deepEqual(parseWatchCliArgs([...base, "--baseline-ids", '{"reviewThreadComments":[],"reviews":["r-1"],"issueComments":[]}']).baseline.reviews, [{ id: "r-1" }]);
  for (const bad of bads) {
    assert.throws(() => parseWatchCliArgs([...base, "--baseline-ids", bad]), /--baseline-ids must be a JSON object of id arrays/, bad);
  }
});

test("probe-copilot-review uses production-safe defaults (1-minute poll, 30-minute timeout)", () => {
  const options = parseWatchCliArgs(["--repo", "owner/repo", "--pr", "17"]);
  assert.equal(options.pollIntervalMs, 60_000);
  assert.equal(options.timeoutMs, 1_800_000);
});

test("probe-copilot-review trims surrounding whitespace from --repo", () => {
  const options = parseWatchCliArgs(["--repo", " owner/repo ", "--pr", "17"]);
  assert.equal(options.repo, "owner/repo");
});

test("probe-copilot-review parses --timeout (0 = single check, restored #1087)", () => {
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "--timeout", "0"]).timeoutMs, 0);
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "--timeout", "60"]).timeoutMs, 60_000);
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1"]).timeoutMs, 1_800_000);
});

test("probe-copilot-review parses --concise/--summary, --jq, --silent flags", () => {
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "--concise"]).concise, true);
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "--summary"]).concise, true);
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "--jq", ".status"]).jq, ".status");
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "--silent"]).silent, true);
  assert.equal(parseWatchCliArgs(["--repo", "o/r", "--pr", "1", "-s"]).silent, true);
});

test("formatProbeConcise surfaces status, counts, and new Copilot comment bodies", () => {
  const text = formatProbeConcise({
    ok: true,
    status: "changed",
    repo: "o/r",
    pr: 17,
    attempts: 2,
    newComments: [{ body: "fix the null check" }],
    newReviews: [{ body: "2 issues found" }],
    newIssueComments: [],
  });
  assert.match(text, /status:\s+changed/);
  assert.match(text, /new threadComments: 1/);
  assert.match(text, /new reviews:\s+1/);
  assert.match(text, /new Copilot comment bodies this round:/);
  assert.match(text, /2 issues found/);
  assert.match(text, /fix the null check/);
});

test("formatProbeConcise reports (none) when no new bodies", () => {
  const text = formatProbeConcise({
    ok: true, status: "timeout", repo: "o/r", pr: 1, attempts: 5,
    newComments: [], newReviews: [], newIssueComments: [],
  });
  assert.match(text, /new Copilot comment bodies this round: \(none\)/);
});

test("probe-copilot-review parses --timeout in seconds", () => {
  const base = ["--repo", "o/r", "--pr", "1"];
  assert.equal(parseWatchCliArgs([...base, "--timeout", "0"]).timeoutMs, 0);
  assert.equal(parseWatchCliArgs([...base, "--timeout", "0.1"]).timeoutMs, 100);
  assert.equal(parseWatchCliArgs([...base, "--timeout", "60"]).timeoutMs, 60_000);
});

test("probe-copilot-review returns changed for a new Copilot comment in a thread of the second page", async () => {
  const first = createThread("c-1", "reviewer", "Please add a test.");
  const second = createThread("c-2", "reviewer", "Older thread on page two.");
  const fresh = createThread("c-3", "copilot-pull-request-reviewer[bot]", "New reply on page two.", "Bot");
  const page = (nodes, pageInfo) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo, nodes } } } } });
  let secondPageReads = 0;
  const runChild = async (_command, args) => {
    const has = (text) => args.some((arg) => arg.includes(text));
    let payload = createActivityPayload();
    if (has("reviewThreads(first: 100, after: $after)")) {
      payload = has("after=p2")
        ? page([{ ...second, comments: { nodes: [...second.comments.nodes, ...(secondPageReads++ > 0 ? fresh.comments.nodes : [])] } }], { hasNextPage: false, endCursor: null })
        : page([first], { hasNextPage: true, endCursor: "p2" });
    }
    return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
  };
  useGhBridge(runChild);
  const result = await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 0 }, { env: {}, runChild });
  assert.equal(result.status, "changed");
  assert.deepEqual(result.newComments.map((comment) => comment.id), ["c-3"]);
});

test("probe-copilot-review activity query asks for the newest 100 reviews and comments", async () => {
  const queries = [];
  const runChild = async (_command, args) => {
    queries.push(args.find((arg) => arg.startsWith("query=")));
    return { code: 0, stdout: JSON.stringify(createActivityPayload()), stderr: "" };
  };
  useGhBridge(runChild);
  await watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 0 }, { env: {}, runChild });
  assert.match(queries[0], /reviews\(last: 100\)/);
  assert.match(queries[0], /comments\(last: 100\)/);
});

test("probe-copilot-review fails when the activity read holds no pull request", async () => {
  for (const activity of [{}, { data: { repository: { pullRequest: null } } }]) {
    const runChild = async (_command, args) => {
      const isThreadRead = args.some((arg) => arg.includes("reviewThreads(first: 100, after: $after)"));
      return { code: 0, stdout: JSON.stringify(isThreadRead ? createActivityPayload() : activity), stderr: "" };
    };
    useGhBridge(runChild);
    await assert.rejects(
      watchCopilotReview({ repo: "owner/repo", pr: 17, pollIntervalMs: 1, timeoutMs: 0 }, { env: {}, runChild }),
      /holds no pull request/,
    );
  }
});



