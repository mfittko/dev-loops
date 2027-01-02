import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { afterAll, test } from "bun:test";

import { runConductorMonitor } from "../../scripts/loop/conductor-monitor.mts";
import { makeGhMock, runNode as runNodeHelper, useGhBridge, withTempDir, writeGhStub as writeGhStubHelper } from "../_helpers.mjs";

const scriptPath = path.resolve("scripts/loop/conductor-monitor.mts");
const mixedThreadsFixturePath = path.resolve("packages/core/test/fixtures/github/review-threads/mixed-threads.json");

// A runNode call without a cwd runs in an empty fixture repo (a .git entry, no .devloops),
// so the monitor loads only the shipped defaults, never the checkout's own .devloops.
const emptyRepo = mkdtempSync(path.join(os.tmpdir(), "dev-loops-conductor-monitor-cwd-"));
mkdirSync(path.join(emptyRepo, ".git"));
afterAll(() => rmSync(emptyRepo, { recursive: true, force: true }));

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, { cwd: emptyRepo, ...options });

async function writeGhStub(tempDir, entries) {
  const { env } = await writeGhStubHelper(tempDir, entries);
  return env;
}

function emptyThreadsPayload() {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [],
          },
        },
      },
    },
  });
}

function buildPrListEntry(pr) {
  return {
    number: pr.number,
    title: pr.title ?? `PR ${pr.number}`,
    url: pr.url ?? `https://github.com/${pr.repo ?? "owner/repo"}/pull/${pr.number}`,
    isDraft: Boolean(pr.isDraft),
    headRefName: pr.headRefName ?? `copilot/pr-${pr.number}`,
    author: { login: pr.authorLogin ?? "copilot-swe-agent" },
  };
}

function buildPrViewEntry(pr) {
  return {
    isDraft: Boolean(pr.isDraft),
    state: pr.state ?? "OPEN",
    number: pr.number,
    reviews: pr.reviews ?? [],
    statusCheckRollup: pr.statusCheckRollup ?? [],
  };
}

function buildRequestedReviewersPayload(pr) {
  if (Array.isArray(pr.requestedReviewers)) {
    return JSON.stringify({ users: pr.requestedReviewers, teams: [] });
  }

  return pr.requestCopilot === true
    ? JSON.stringify({ users: [{ login: "copilot-pull-request-reviewer[bot]" }], teams: [] })
    : JSON.stringify({ users: [], teams: [] });
}

function buildGhEntries({ repo = "owner/repo", prs }) {
  const entries = [{
    assertArgs: ["pr", "list", "--repo", repo, "--state", "open", "--limit", "100", "--json", "number,title,url,isDraft,headRefName,author"],
    stdout: `${JSON.stringify(prs.map((pr) => buildPrListEntry({ ...pr, repo })))}\n`,
  }];

  for (const pr of prs) {
    entries.push(
      {
        assertArgs: ["pr", "view", String(pr.number), "--repo", repo],
        stdout: `${JSON.stringify(buildPrViewEntry(pr))}\n`,
      },
      {
        assertArgs: ["api", `repos/${repo}/pulls/${pr.number}/requested_reviewers`],
        stdout: `${buildRequestedReviewersPayload(pr)}\n`,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: `${pr.threadsPayload ?? emptyThreadsPayload()}\n`,
      },
    );
  }

  return entries;
}

// A PR with one completed Copilot round on an older commit and green CI.
const ROUND_CAP_PRS = [{
  number: 17,
  reviews: [{
    id: "r-1",
    author: { login: "copilot-pull-request-reviewer[bot]" },
    state: "COMMENTED",
    submittedAt: "2026-06-02T08:00:00Z",
    commit: { oid: "oldsha-1" },
  }],
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
}];

async function firstPrState(repoRoot) {
  const { runChild } = makeGhMock(buildGhEntries({ prs: ROUND_CAP_PRS }));
  const result = await runConductorMonitor({ repo: "owner/repo" }, { runChild, repoRoot, env: {} });
  return result.prs[0].state;
}

test("conductor-monitor reports queue_complete and no phase summaries when no open PRs exist", async () => {
  await withTempDir(async (tempDir) => {
    const subagentsDir = path.join(tempDir, "tmp", "phases", "phase-1", "subagents");
    await mkdir(path.join(tempDir, ".git"));
    await mkdir(subagentsDir, { recursive: true });
    await writeFile(path.join(subagentsDir, "run-failed.md"), "- agent: fixer\n- status: failed\n", "utf8");
    const env = await writeGhStub(tempDir, [{
      assertArgs: ["pr", "list", "--repo", "owner/repo", "--state", "open", "--limit", "100", "--json", "number,title,url,isDraft,headRefName,author"],
      stdout: "[]\n",
    }]);

    const result = await runNode(["--repo", "owner/repo"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");

    const { checkedAt, ...payload } = JSON.parse(result.stdout);
    assert.deepEqual(payload, {
      ok: true,
      repo: "owner/repo",
      prCount: 0,
      queueStatus: "queue_complete",
      needsAttentionCount: 0,
      summary: { waiting: 0, needsAttention: 0, blocked: 0, done: 0 },
      prs: [],
    });
  });
});

test("conductor-monitor refuses the removed --auto-resume option", async () => {
  const result = await runNode(["--repo", "owner/repo", "--auto-resume"]);

  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).error, "Unknown argument: --auto-resume");
});

test("conductor-monitor interprets each PR with the refinement config loaded from .devloops", async () => {
  await withTempDir(async (repoRoot) => {
    await mkdir(path.join(repoRoot, ".git"));
    const defaultState = await firstPrState(repoRoot);
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 1\n", "utf8");
    assert.equal(await firstPrState(repoRoot), "round_cap_clean_fallback");
    assert.notEqual(defaultState, "round_cap_clean_fallback");
    // maxCopilotRounds 0 means the cap does not apply, so the one completed round never caps the PR.
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 0\n", "utf8");
    assert.equal(await firstPrState(repoRoot), defaultState);
  });
});

test("conductor-monitor loads .devloops from the repo root when run from a checkout subdirectory", async () => {
  await withTempDir(async (repoRoot) => {
    execFileSync("git", ["init", "-q"], { cwd: repoRoot });
    await mkdir(path.join(repoRoot, "tmp"));
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 1\n", "utf8");
    assert.equal(await firstPrState(path.join(repoRoot, "tmp")), "round_cap_clean_fallback");
  });
});

test("conductor-monitor reports gh runtime failures", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-conductor-monitor-gh-failure-"));

  try {
    const env = await writeGhStub(tempDir, [{
      assertArgs: ["pr", "list", "--repo", "owner/repo", "--state", "open", "--limit", "100", "--json", "number,title,url,isDraft,headRefName,author"],
      stderr: "gh exploded\n",
      exitCode: 1,
    }]);

    const result = await runNode(["--repo", "owner/repo"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /gh exploded/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("conductor-monitor fails closed when the PR list answer is no list", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-conductor-monitor-invalid-list-"));

  try {
    const env = await writeGhStub(tempDir, [{
      assertArgs: ["pr", "list", "--repo", "owner/repo", "--state", "open", "--limit", "100", "--json", "number,title,url,isDraft,headRefName,author"],
      stdout: "{}\n",
    }]);

    const result = await runNode(["--repo", "owner/repo"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /nodes/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("conductor-monitor reports monitoring when open PRs are still in healthy wait states", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-conductor-monitor-waiting-"));

  try {
    const env = await writeGhStub(tempDir, buildGhEntries({
      prs: [
        {
          number: 17,
          title: "Add monitor status report",
          requestCopilot: true,
        },
      ],
    }));

    const result = await runNode(["--repo", "owner/repo"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");

    const payload = JSON.parse(result.stdout);
    assert.equal(payload.queueStatus, "monitoring");
    assert.equal(payload.needsAttentionCount, 0);
    assert.equal(payload.summary.waiting, 1);
    assert.equal(payload.summary.needsAttention, 0);
    assert.equal(payload.prs[0].number, 17);
    assert.equal(payload.prs[0].state, "waiting_for_copilot_review");
    assert.equal(payload.prs[0].loopDisposition, "pending");
    assert.equal(payload.prs[0].needsAttention, false);
    assert.equal(payload.prs[0].snapshot.copilotReviewRequestStatus, "requested");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("conductor-monitor flags unresolved-feedback PRs as needing attention while preserving pending waits", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-conductor-monitor-attention-"));
  const mixedThreadsFixture = await readFile(mixedThreadsFixturePath, "utf8");

  try {
    const env = await writeGhStub(tempDir, buildGhEntries({
      prs: [
        {
          number: 17,
          title: "Add conductor monitor wrapper",
          reviews: [{ id: "r-1", author: { login: "copilot-pull-request-reviewer[bot]" } }],
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
          threadsPayload: mixedThreadsFixture,
        },
        {
          number: 18,
          title: "Document monitor pattern",
          requestCopilot: true,
        },
      ],
    }));

    const result = await runNode(["--repo", "owner/repo"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");

    const payload = JSON.parse(result.stdout);
    assert.equal(payload.queueStatus, "attention_needed");
    assert.equal(payload.needsAttentionCount, 1);
    assert.equal(payload.summary.waiting, 1);
    assert.equal(payload.summary.needsAttention, 1);
    assert.equal(payload.summary.blocked, 0);

    const actionable = payload.prs.find((pr) => pr.number === 17);
    const waiting = payload.prs.find((pr) => pr.number === 18);

    assert.equal(actionable.state, "unresolved_feedback_present");
    assert.equal(actionable.loopDisposition, "unresolved_feedback");
    assert.equal(actionable.needsAttention, true);
    assert.equal(actionable.snapshot.unresolvedThreadCount, 2);
    assert.equal(actionable.snapshot.actionableThreadCount, 1);

    assert.equal(waiting.state, "waiting_for_copilot_review");
    assert.equal(waiting.loopDisposition, "pending");
    assert.equal(waiting.needsAttention, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("conductor-monitor reports both PRs when the head of the first moves between the CI reads", async () => {
  await withTempDir(async (repoRoot) => {
    const entries = buildGhEntries({ prs: [{ number: 17 }, { number: 18 }] }).map((entry) => {
      if (entry.assertArgs[1] !== "view") return entry;
      const view = { ...JSON.parse(entry.stdout), headRefOid: "abc", statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }] };
      return { ...entry, stdout: JSON.stringify(view) };
    });
    const { runChild: base } = makeGhMock(entries, { matchMode: "claims" });
    const runChild = useGhBridge(async (cmd, args, ...rest) => (args[2] === "17" && args.at(-1) === "headRefOid,statusCheckRollup"
      ? { code: 0, stdout: JSON.stringify({ headRefOid: "def", statusCheckRollup: [] }), stderr: "" }
      : base(cmd, args, ...rest)));

    const payload = await runConductorMonitor({ repo: "owner/repo" }, { runChild, repoRoot, env: {} });

    assert.deepEqual(payload.prs.map((pr) => [pr.number, pr.snapshot.ciStatus]), [[17, "pending"], [18, "success"]]);
  });
});
