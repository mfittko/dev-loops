import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "bun:test";
import { evaluateConductorRouting } from "@dev-loops/core/loop/conductor-routing";
import { interpretReviewerLoopState } from "@dev-loops/core/loop/reviewer-loop-state";
import { runNode as runNodeHelper, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";

const scriptPath = path.resolve("scripts/loop/detect-reviewer-loop-state.mjs");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

const writeJson = writeJsonHelper;

const writeGhStub = (tempDir, entries) => writeGhStubHelper(tempDir, entries);

test("detect-reviewer-loop-state --input reports re_review_needed for a submitted review on an older head", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-rerequest-"));

  try {
    const snapshotPath = path.join(tempDir, "snapshot.json");
    await writeJson(snapshotPath, {
      prExists: true,
      prNumber: 17,
      prHeadSha: "def",
      submittedReviewPresent: true,
      submittedReviewCommitSha: "abc",
      reviewRequested: false,
    });
    const result = await runNode(["--input", snapshotPath]);
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).state, "re_review_needed");
    assert.ok(JSON.parse(result.stdout).allowedTransitions.includes("submitted_review"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-reviewer-loop-state auto-detect returns review_requested when reviewer is requested", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-requested-"));

  try {
    // Reviewer scope is auto-resolved from PR requested reviewers (no
    // --reviewer-login flag exists): one requested_reviewers read resolves the
    // scope and serves fetchReviewRequested.
    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({
          isDraft: false,
          state: "OPEN",
          number: 17,
          headRefOid: "abc123",
        }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[{"login":"pi-reviewer"}],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"],
        stdout: "[]\n",
      },
    ]);

    const result = await runNode([
      "--repo",
      "owner/repo",
      "--pr",
      "17",
    ], { env });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state, "review_requested");
    assert.equal(output.snapshot.reviewRequested, true);
    assert.equal(output.snapshot.reviewerScope, "single_reviewer");
    assert.equal(output.snapshot.reviewerLogin, "pi-reviewer");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-reviewer-loop-state auto-detect returns waiting_for_user_submit for current-head draft review", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-draft-"));

  try {
    const localStatePath = path.join(tempDir, "local-state.json");
    await writeJson(localStatePath, { draftReviewNotificationStatus: "notified" });

    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "abc123" }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"],
        stdout: JSON.stringify([
          {
            id: 100,
            state: "PENDING",
            user: { login: "pi-reviewer" },
            commit_id: "abc123",
            html_url: "https://github.test/review/100",
          },
        ]) + "\n",
      },
    ]);

    const result = await runNode([
      "--repo",
      "owner/repo",
      "--pr",
      "17",
      "--local-state",
      localStatePath,
    ], { env });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state, "waiting_for_user_submit");
    assert.equal(output.snapshot.draftReviewPosted, true);
    assert.equal(output.snapshot.draftReviewUrl, "https://github.test/review/100");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("detect-reviewer-loop-state auto-detect treats missing local state as empty metadata", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-missing-local-"));

  try {
    const missingLocalStatePath = path.join(tempDir, "missing-state.json");

    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "abc123" }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"],
        stdout: "[]\n",
      },
    ]);

    const result = await runNode([
      "--repo",
      "owner/repo",
      "--pr",
      "17",
      "--local-state",
      missingLocalStatePath,
    ], { env });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state, "waiting_for_review_request");
    assert.equal(output.snapshot.prExists, true);
    assert.equal(output.snapshot.reviewerScope, "all_reviewers");
    assert.equal(output.snapshot.reviewerLogin, null);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("detect-reviewer-loop-state auto-detect keeps fresh pending review ahead of historical submitted review", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-rereview-draft-"));

  try {
    const localStatePath = path.join(tempDir, "local-state.json");
    await writeJson(localStatePath, { draftReviewNotificationStatus: "notified" });

    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "newsha" }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"],
        stdout: JSON.stringify([
          {
            id: 200,
            state: "COMMENTED",
            user: { login: "pi-reviewer" },
            body: "Please rename this.",
            commit_id: "oldsha",
            html_url: "https://github.test/review/200",
          },
          {
            id: 201,
            state: "PENDING",
            user: { login: "pi-reviewer" },
            commit_id: "newsha",
            html_url: "https://github.test/review/201",
          },
        ]) + "\n",
      },
    ]);

    const result = await runNode([
      "--repo",
      "owner/repo",
      "--pr",
      "17",
      "--local-state",
      localStatePath,
    ], { env });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.state, "waiting_for_user_submit");
    assert.equal(output.snapshot.submittedReviewPresent, true);
    assert.equal(output.snapshot.submittedReviewCommitSha, "oldsha");
    assert.equal(output.snapshot.submittedReviewState, "COMMENTED");
    assert.equal(output.snapshot.draftReviewCommitSha, "newsha");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-reviewer-loop-state auto-detect marks stale draft as review_invalidated", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-invalidated-"));

  try {
    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "newsha" }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"],
        stdout: JSON.stringify([
          { id: 101, state: "PENDING", user: { login: "pi-reviewer" }, commit_id: "oldsha", html_url: "u" },
        ]) + "\n",
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).state, "review_invalidated");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-reviewer-loop-state counts only canonical submitted-review states", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-states-"));

  try {
    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "abc123" }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"],
        stdout: JSON.stringify([
          // The non-canonical state gets the higher id: without the whitelist
          // filter it would win pickLatestById, so this test fails if the
          // filter is dropped.
          { id: 300, state: "COMMENTED", user: { login: "pi-reviewer" }, commit_id: "abc123", body: "Looks fine." },
          { id: 301, state: "NOT_A_REVIEW_STATE", user: { login: "pi-reviewer" }, commit_id: "abc123" },
        ]) + "\n",
      },
    ]);

    const result = await runNode([
      "--repo",
      "owner/repo",
      "--pr",
      "17",
    ], { env });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    // The whitelisted review counts as the submitted one; the unknown state never does.
    assert.equal(output.snapshot.submittedReviewPresent, true);
    assert.equal(output.snapshot.submittedReviewState, "COMMENTED");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-reviewer-loop-state auto-detect fails when gh stub call budget is exceeded", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-budget-"));

  try {
    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo"],
        stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "abc" }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const parsed = JSON.parse(result.stderr);
    assert.equal(parsed.ok, false);
    // The stub reports the overflowing call's index and args; only the budget-exceeded prefix is stable.
    assert.match(parsed.error, /^gh command failed: unexpected extra gh call #2: /);
    assert.match(parsed.error, /requested_reviewers/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-reviewer-loop-state rejects malformed arguments deterministically", async () => {
  const missingPr = await runNode(["--repo", "owner/repo"]);
  assert.equal(missingPr.code, 1);
  assert.deepEqual(JSON.parse(missingPr.stderr), {
    ok: false,
    error: "Auto-detect mode requires both --repo <owner/name> and --pr <number>",
  });

  const zeroPr = await runNode(["--repo", "owner/repo", "--pr", "0"]);
  assert.equal(zeroPr.code, 1);
  assert.deepEqual(JSON.parse(zeroPr.stderr), {
    ok: false,
    error: "--pr must be a positive integer",
  });

  const mixed = await runNode(["--input", "/tmp/snapshot.json", "--repo", "owner/repo", "--pr", "17"]);
  assert.equal(mixed.code, 1);
  assert.deepEqual(JSON.parse(mixed.stderr), {
    ok: false,
    error: "Choose exactly one input source: --input <path> or --repo/--pr auto-detect",
  });

  const badBool = await runNode(["--repo", "owner/repo", "--pr", "17", "--review-requested", "maybe"]);
  assert.equal(badBool.code, 1);
  assert.deepEqual(JSON.parse(badBool.stderr), {
    ok: false,
    error: "--review-requested must be true or false",
  });

  const unknown = await runNode(["--repo", "owner/repo", "--pr", "17", "--wat"]);
  assert.equal(unknown.code, 1);
  assert.deepEqual(JSON.parse(unknown.stderr), {
    ok: false,
    error: "Unknown argument: --wat",
  });
});

test("detect-reviewer-loop-state auto-detect reads every review page and excludes Copilot logins from the human reviewers", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-auto-pages-"));

  try {
    const requested = '{"users":[{"login":"Copilot"},{"login":"copilot-pull-request-reviewer[bot]"},{"login":"pi-reviewer"}],"teams":[]}\n';
    const pageOne = Array.from({ length: 30 }, (_, index) => ({ id: index + 1, state: "COMMENTED", user: { login: "someone-else" }, commit_id: "old" }));
    const pageTwo = [{ id: 31, state: "APPROVED", user: { login: "pi-reviewer" }, commit_id: "abc123" }];
    const { env } = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo"], stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "abc123" }) + "\n" },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: requested },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"], stdout: JSON.stringify([pageOne, pageTwo]) + "\n" },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.snapshot.reviewerLogin, "pi-reviewer");
    assert.equal(output.snapshot.submittedReviewPresent, true);
    assert.equal(output.snapshot.submittedReviewCommitSha, "abc123");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function detectWith({ requested = [], reviews = [] }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reviewer-non-human-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo"], stdout: JSON.stringify({ isDraft: false, state: "OPEN", number: 17, headRefOid: "abc123" }) + "\n" },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: JSON.stringify({ users: requested.map((login) => ({ login })), teams: [] }) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews"], stdout: JSON.stringify(reviews) + "\n" },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const COPILOT_REVIEW = { id: 501, state: "COMMENTED", user: { login: "copilot-pull-request-reviewer[bot]" }, commit_id: "abc123", body: "Copilot reviewed 2 files." };
const GATE_VERDICT = { id: 502, state: "COMMENTED", user: { login: "loop-account" }, commit_id: "abc123", body: "### Gate review: `draft_gate`\n\nVerdict: clean" };
const EMPTY_REVIEW = { id: 503, state: "COMMENTED", user: { login: "loop-account" }, commit_id: "abc123", body: "" };
const NON_HUMAN_REVIEWS = [COPILOT_REVIEW, GATE_VERDICT, EMPTY_REVIEW];

for (const [name, reviews] of [
  ["a Copilot review", [COPILOT_REVIEW]],
  ["a gate verdict", [GATE_VERDICT]],
  ["an empty COMMENTED review", [EMPTY_REVIEW]],
  ["a COMMENTED review without a body field", [{ ...EMPTY_REVIEW, body: undefined }]],
  ["all three kinds", NON_HUMAN_REVIEWS],
]) {
  test(`detect-reviewer-loop-state does not count ${name} as a submitted review`, async () => {
    const output = await detectWith({ reviews });
    assert.equal(output.snapshot.submittedReviewPresent, false);
    assert.equal(output.state, "waiting_for_review_request");
  });
}

test("detect-reviewer-loop-state keeps a human approval ahead of newer non-human reviews", async () => {
  const approval = { id: 400, state: "APPROVED", user: { login: "human" }, commit_id: "human-sha", body: "" };
  const output = await detectWith({ reviews: [approval, ...NON_HUMAN_REVIEWS] });
  assert.equal(output.snapshot.submittedReviewState, "APPROVED");
  assert.equal(output.snapshot.submittedReviewCommitSha, "human-sha");
});

test("detect-reviewer-loop-state counts a human COMMENTED review with a text", async () => {
  const comment = { id: 400, state: "COMMENTED", user: { login: "human" }, commit_id: "abc123", body: "Please rename this." };
  const output = await detectWith({ reviews: [comment, ...NON_HUMAN_REVIEWS] });
  assert.equal(output.snapshot.submittedReviewPresent, true);
  assert.equal(output.state, "submitted_review");
});

test("detect-reviewer-loop-state does not treat a requested Copilot review as review_requested", async () => {
  const output = await detectWith({ requested: ["Copilot"] });
  assert.equal(output.snapshot.reviewRequested, false);
  assert.equal(output.state, "waiting_for_review_request");
});

test("detect-reviewer-loop-state reports review_requested for two requested human reviewers", async () => {
  const output = await detectWith({ requested: ["human", "other-human"] });
  assert.equal(output.snapshot.reviewRequested, true);
});

test("detect-reviewer-loop-state counts an empty COMMENTED review of the one requested human reviewer", async () => {
  const output = await detectWith({ requested: ["loop-account"], reviews: [EMPTY_REVIEW] });
  assert.equal(output.snapshot.submittedReviewPresent, true);
});

test("detect-reviewer-loop-state keeps a PR with only non-human reviews on the Copilot loop", async () => {
  const { snapshot } = await detectWith({ reviews: NON_HUMAN_REVIEWS });
  const reviewerState = interpretReviewerLoopState(snapshot).state;
  for (const copilotState of [
    "pr_ready_no_feedback",
    "ready_to_rerequest_review",
    "low_signal_converged",
    "round_cap_clean_fallback",
    "round_cap_reached",
    "internal_tooling_direct_gate",
    "copilot_unavailable",
  ]) {
    const routing = evaluateConductorRouting({ target: { repo: "owner/repo", pr: 17 }, copilotState, reviewerState });
    assert.equal(routing.routingOutcome, "handoff_to_copilot_loop", copilotState);
  }
});
