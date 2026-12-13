import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { addLocalOrigin, DEFAULT_TEST_PR_BODY, initGitFixture, runGitFixture, resolverTestEnv, writeGhStub, runNode as runNodeHelper } from "../_helpers.mjs";

import {
  expectedWorktreeBranchRef,
  parseBuildHandoffEnvelopeCliArgs,
  selectLinkedWorktreeRoot,
} from "../../scripts/loop/build-handoff-envelope.mjs";

const scriptPath = path.resolve("scripts/loop/build-handoff-envelope.mjs");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

// Minimal resolver output fixture (from resolve-dev-loop-startup.mjs)
function makeResolverOutput(overrides = {}) {
  return {
    ok: true,
    bundleKind: "resolved",
    selectedStrategy: "issue_intake",
    requiredReads: ["skills/docs/public-dev-loop-contract.md"],
    nextAction: "Normalize the issue, confirm scope",
    canonicalStateSummary: {
      target: { kind: "issue", issue: 42 },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
      executionMode: "bounded_handoff",
      loopState: "issue_intake_start",
    },
    bundle: {
      bundleKind: "resolved",
      activeArtifact: { kind: "issue", issue: 42, pr: null, branch: null, phase: null },
      artifactState: "not_applicable",
      issueLinkageResolution: "resolved_no_open_pr",
      canonicalState: {
        target: { kind: "issue", issue: 42, pr: null, linkedPr: null, branch: null, phase: null },
        ownership: "local",
        nextActor: "local",
        status: "active",
        authorization: "authorized",
      },
      selectedStrategy: "issue_intake",
      executionMode: "bounded_handoff",
      nextAction: "Normalize the issue, confirm scope",
      routeKind: "route",
      selectedGate: "issue_intake",
      waitSemantics: "default",
    },
    ...overrides,
  };
}

async function writeTempJson(tempDir, name, value) {
  const filePath = path.join(tempDir, name);
  await writeFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
  return filePath;
}

for (const strategy of ["review", "wait_watch"]) test(`build-handoff-envelope preserves stateless ${strategy} with multiple closing issues`, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-envelope-review-"));
  try {
    const repoDir = path.join(tempDir, "repo");
    await mkdir(repoDir);
    initGitFixture(repoDir, { branch: "main", remote: "https://github.com/o/r.git" });
    const checkout = path.join(repoDir, "tmp/worktrees/dev-loops/pr-42");
    runGitFixture(repoDir, ["worktree", "add", "-q", "-b", "review-target", checkout]);
    const bin = path.join(tempDir, "bin");
    await mkdir(bin);
    const pr = {
      number: 42, url: "https://github.com/o/r/pull/42", state: "OPEN", isDraft: false,
      headRefName: "review-target", headRefOid: runGitFixture(checkout, ["rev-parse", "HEAD"]),
      headRepository: { name: "r" }, headRepositoryOwner: { login: "o" },
      author: { login: "someone-else" }, assignees: [], body: "Review this change.",
      closingIssuesReferences: [{ number: 7 }, { number: 8 }],
    };
    const expectedReads = [
      ["pr", "view", "42", "--repo", "o/r", "--json", "author,state,mergedAt,assignees,closingIssuesReferences,body,isDraft"],
      ["pr", "view", "42", "--repo", "o/r", "--json", "number,url,headRefName,headRefOid,headRepository,headRepositoryOwner,body,isDraft,state,mergedAt,closingIssuesReferences"],
      ["issue", "view", "7", "--repo", "o/r", "--json", "body"],
      ["issue", "view", "8", "--repo", "o/r", "--json", "body"],
    ];
    const stub = await writeGhStub(bin, [
      ...expectedReads.map((assertArgs) => ({ assertArgs, stdout: JSON.stringify(assertArgs[0] === "pr" ? pr : { body: "" }) })),
      // Record overflow even when the caller catches the failed operation.
      { exitCode: 97, stderr: "unexpected extra gh call\n" },
    ], { logCalls: true, repeatLastOnOverflow: true });
    const options = { cwd: checkout, env: { ...stub.env, ...resolverTestEnv() } };
    const startup = await runNodeHelper(path.resolve("cli/index.mjs"),
      ["loop", "startup", "--pr", "42", "--review", "--no-reconcile"], options);
    assert.equal(startup.code, 0, startup.stderr);
    const resolved = JSON.parse(startup.stdout);
    assert.equal(resolved.selectedStrategy, "review");
    if (strategy === "wait_watch") resolved.selectedStrategy = resolved.bundle.selectedStrategy = "wait_watch";
    const input = await writeTempJson(tempDir, "startup.json", resolved);
    const built = await runNode(["--input", input, "--repo", "o/r"], options);
    assert.equal(built.code, 0, built.stderr);
    const envelope = JSON.parse(built.stdout);
    assert.equal(envelope.nextAction, resolved.bundle.nextAction);
    if (strategy === "review") assert.ok(envelope.requiredReads.includes("skills/review/SKILL.md"));
    assert.deepEqual(envelope.target, { kind: "pr", repo: "o/r", pr: 42 });
    assert.deepEqual((await readFile(stub.ghLogPath, "utf8")).trim().split("\n").map(JSON.parse), expectedReads);
    assert.equal(Number(await readFile(stub.counterPath, "utf8")), expectedReads.length);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Real startup on an open PR, then emission against the live PR read (`changePr` rewrites it).
async function withPrStartup(prChanges, fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-envelope-pr-"));
  try {
    const repoDir = path.join(tempDir, "repo");
    await mkdir(repoDir);
    initGitFixture(repoDir, { branch: "main", remote: "https://github.com/o/r.git" });
    const checkout = path.join(repoDir, "tmp/worktrees/dev-loops/pr-42");
    runGitFixture(repoDir, ["worktree", "add", "-q", "-b", "pr-target", checkout]);
    const bin = path.join(tempDir, "bin");
    await mkdir(bin);
    const pr = {
      number: 42, url: "https://github.com/o/r/pull/42", state: "OPEN", isDraft: true, mergedAt: null,
      headRefName: "pr-target", headRefOid: runGitFixture(checkout, ["rev-parse", "HEAD"]),
      headRepository: { name: "r" }, headRepositoryOwner: { login: "o" },
      author: { login: "someone-else" }, assignees: [], body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], ...prChanges,
    };
    const stub = await writeGhStub(bin, [{ stdout: JSON.stringify(pr) }], { repeatLastOnOverflow: true });
    const options = { cwd: checkout, env: { ...stub.env, ...resolverTestEnv() } };
    const startup = await runNodeHelper(path.resolve("cli/index.mjs"), ["loop", "startup", "--pr", "42", "--no-reconcile"], options);
    assert.equal(startup.code, 0, startup.stderr);
    const resolved = JSON.parse(startup.stdout);
    const input = await writeTempJson(tempDir, "startup.json", resolved);
    await fn({
      resolved,
      build: () => runNode(["--input", input, "--repo", "o/r"], options),
      changePr: (changes) => writeFile(stub.sequencePath, JSON.stringify([{ stdout: JSON.stringify({ ...pr, ...changes }) }])),
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("build-handoff-envelope emits a foreign-only PR on the zero-issue path", async () => {
  await withPrStartup({ closingIssuesReferences: [{ number: 900, repository: { name: "other", owner: { login: "x" } } }] }, async (f) => {
    assert.equal(f.resolved.canonicalStateSummary.target.issue, null);
    const built = await f.build();
    assert.equal(built.code, 0, built.stderr);
    const envelope = JSON.parse(built.stdout);
    assert.deepEqual(envelope.target, { kind: "pr", repo: "o/r", pr: 42 });
    assert.equal(envelope.specSource, "pr_body");
  });
}, 30000);

for (const [state, changes] of [["closed", { state: "CLOSED" }], ["merged", { state: "MERGED", mergedAt: "2026-11-01T00:00:00Z" }]]) {
  test(`build-handoff-envelope refuses with pr_not_open when the PR is ${state} after startup`, async () => {
    await withPrStartup({}, async (f) => {
      await f.changePr(changes);
      const built = await f.build();
      assert.equal(built.code, 1);
      const refusal = JSON.parse(built.stderr);
      assert.match(refusal.error, new RegExp(`^pr_not_open: PR #42 is ${state}`));
      assert.equal(refusal.reason, "pr_not_open");
      assert.deepEqual(refusal.detail, { state });
      assert.equal(refusal.recovery, "operator: reopen the PR or start a new target");
    });
  }, 30000);
}

test("build-handoff-envelope carries target.parentIssue and leaves unitBoundaries.resume unchanged", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-parent-"));
  try {
    const plain = makeResolverOutput();
    const withParent = makeResolverOutput();
    withParent.bundle.activeArtifact = { ...withParent.bundle.activeArtifact, parentIssue: 40 };
    const envelopes = [];
    for (const [name, output] of [["plain.json", plain], ["parent.json", withParent]]) {
      const result = await runNode(["--input", await writeTempJson(tempDir, name, output), "--repo", "owner/test-repo"]);
      assert.equal(result.code, 0, result.stderr);
      envelopes.push(JSON.parse(result.stdout));
    }
    assert.equal(Object.hasOwn(envelopes[0].target, "parentIssue"), false);
    assert.deepEqual(envelopes[1].target, { kind: "issue", repo: "owner/test-repo", issue: 42, parentIssue: 40 });
    assert.ok(envelopes[1].unitBoundaries?.resume);
    assert.deepEqual(envelopes[1].unitBoundaries, envelopes[0].unitBoundaries);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

test("parseBuildHandoffEnvelopeCliArgs --help returns help flag", () => {
  const opts = parseBuildHandoffEnvelopeCliArgs(["--help"]);
  assert.equal(opts.help, true);
});

test("parseBuildHandoffEnvelopeCliArgs -h returns help flag", () => {
  const opts = parseBuildHandoffEnvelopeCliArgs(["-h"]);
  assert.equal(opts.help, true);
});

test("parseBuildHandoffEnvelopeCliArgs rejects missing --input", () => {
  assert.throws(
    () => parseBuildHandoffEnvelopeCliArgs([]),
    /--input.*is required/i,
  );
});

test("parseBuildHandoffEnvelopeCliArgs parses --input", () => {
  const opts = parseBuildHandoffEnvelopeCliArgs(["--input", "resolver.json"]);
  assert.equal(opts.help, false);
  assert.equal(opts.inputPath, "resolver.json");
  assert.equal(opts.gateState, undefined);
  assert.equal(opts.overrides, undefined);
  assert.equal(opts.repo, undefined);
});

test("parseBuildHandoffEnvelopeCliArgs parses --gate-state", () => {
  const gs = JSON.stringify({ currentHeadSha: "abc123" });
  const opts = parseBuildHandoffEnvelopeCliArgs(["--input", "r.json", "--gate-state", gs]);
  assert.equal(opts.gateState, gs);
});

test("parseBuildHandoffEnvelopeCliArgs parses --overrides", () => {
  const ov = JSON.stringify({ mergeAuthorized: true });
  const opts = parseBuildHandoffEnvelopeCliArgs(["--input", "r.json", "--overrides", ov]);
  assert.equal(opts.overrides, ov);
});

test("parseBuildHandoffEnvelopeCliArgs parses --repo", () => {
  const opts = parseBuildHandoffEnvelopeCliArgs(["--input", "r.json", "--repo", "owner/name"]);
  assert.equal(opts.repo, "owner/name");
});

test("parseBuildHandoffEnvelopeCliArgs rejects unknown flag", () => {
  assert.throws(
    () => parseBuildHandoffEnvelopeCliArgs(["--input", "r.json", "--unknown"]),
    /Unknown argument/i,
  );
});

test("parseBuildHandoffEnvelopeCliArgs rejects --input with missing value", () => {
  assert.throws(
    () => parseBuildHandoffEnvelopeCliArgs(["--input"]),
    /Missing value for --input/i,
  );
});

// ---------------------------------------------------------------------------
// Local worktree binding (#2532) — pure decision, no git spawned
// ---------------------------------------------------------------------------

function registrations(mainPath, linked) {
  return [{ path: mainPath, head: "a".repeat(40), branch: "refs/heads/main" }, ...linked];
}

function linkedWorktree(dir, branch) {
  return { path: dir, head: "b".repeat(40), branch };
}

// Real directories so the shared containment helper's realpath normalization is exercised.
async function withWorktreeDirs(prefix, names, fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    const dirs = {};
    for (const name of names) {
      dirs[name] = path.join(tempDir, name);
      await mkdir(dirs[name], { recursive: true });
    }
    return await fn(dirs);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("selectLinkedWorktreeRoot binds a linked worktree on the target's branch", async () => {
  await withWorktreeDirs("bind-local-worktree-", ["main", "issue42", "elsewhere"], async (dirs) => {
    const entries = registrations(dirs.main, [linkedWorktree(dirs.issue42, "refs/heads/issue-42")]);
    // A non-namespaced checkout (`/work/issue-42`) binds exactly like a tmp/worktrees one.
    assert.equal(selectLinkedWorktreeRoot(entries, dirs.issue42, "refs/heads/issue-42"),
      realpathSync(dirs.issue42));
    const subdir = path.join(dirs.issue42, "packages", "core");
    await mkdir(subdir, { recursive: true });
    assert.equal(selectLinkedWorktreeRoot(entries, subdir, "refs/heads/issue-42"),
      realpathSync(dirs.issue42));
  });
});

test("selectLinkedWorktreeRoot does not bind the main worktree", async () => {
  await withWorktreeDirs("bind-local-main-", ["main", "issue42"], async (dirs) => {
    const entries = registrations(dirs.main, [linkedWorktree(dirs.issue42, "refs/heads/issue-42")]);
    assert.equal(selectLinkedWorktreeRoot(entries, dirs.main, "refs/heads/issue-42"), undefined);
    assert.equal(selectLinkedWorktreeRoot(entries, path.join(dirs.main, "scripts"), "refs/heads/main"),
      undefined);
  });
});

test("selectLinkedWorktreeRoot does not bind a linked worktree on another branch", async () => {
  await withWorktreeDirs("bind-local-otherbranch-", ["main", "work", "other"], async (dirs) => {
    const entries = registrations(dirs.main, [linkedWorktree(dirs.other, "refs/heads/issue-99")]);
    assert.equal(selectLinkedWorktreeRoot(entries, dirs.other, "refs/heads/issue-42"), undefined);
    // A detached registration carries no branch, so it owns no target.
    const detached = registrations(dirs.main, [{ path: dirs.other, head: "c".repeat(40) }]);
    assert.equal(selectLinkedWorktreeRoot(detached, dirs.other, "refs/heads/issue-42"), undefined);
  });
});

test("selectLinkedWorktreeRoot does not bind without a derivable branch identity", async () => {
  await withWorktreeDirs("bind-local-noidentity-", ["main", "issue42"], async (dirs) => {
    const entries = registrations(dirs.main, [linkedWorktree(dirs.issue42, "refs/heads/issue-42")]);
    assert.equal(selectLinkedWorktreeRoot(entries, dirs.issue42, null), undefined);
    assert.equal(selectLinkedWorktreeRoot(entries, dirs.issue42, ""), undefined);
    assert.equal(expectedWorktreeBranchRef({ branch: null }, "local_branch"), null);
    assert.equal(expectedWorktreeBranchRef({ issue: null }, "local_phase"), null);
    assert.equal(expectedWorktreeBranchRef({ pr: 7 }, "pr"), null);
    assert.equal(expectedWorktreeBranchRef({ branch: "feat/x" }, "local_branch"), "refs/heads/feat/x");
    assert.equal(expectedWorktreeBranchRef({ issue: 42 }, "local_phase"), "refs/heads/issue-42");
  });
});

test("selectLinkedWorktreeRoot does not bind an unregistered cwd", async () => {
  await withWorktreeDirs("bind-local-unregistered-", ["main", "issue42", "stray"], async (dirs) => {
    const entries = registrations(dirs.main, [linkedWorktree(dirs.issue42, "refs/heads/issue-42")]);
    assert.equal(selectLinkedWorktreeRoot(entries, dirs.stray, "refs/heads/issue-42"), undefined);
    assert.equal(selectLinkedWorktreeRoot(entries, "/nonexistent/elsewhere", "refs/heads/issue-42"),
      undefined);
    // No registration block to reason from (git failed, or a single main entry).
    assert.equal(selectLinkedWorktreeRoot([], dirs.issue42, "refs/heads/issue-42"), undefined);
    assert.equal(selectLinkedWorktreeRoot([entries[0]], dirs.issue42, "refs/heads/issue-42"), undefined);
  });
});

test("build-handoff-envelope binds cwd to an existing non-namespaced issue worktree", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "bind-local-e2e-"));
  try {
    const { execFileSync } = await import("node:child_process");
    const repoDir = path.join(tempDir, "repo");
    const worktreeDir = path.join(tempDir, "work", "issue-42");
    await mkdir(repoDir, { recursive: true });
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@example.com");
    git(repoDir, "config", "user.name", "Test");
    git(repoDir, "remote", "add", "origin", "https://github.com/owner/test-repo.git");
    await writeFile(path.join(repoDir, "README.md"), "fixture\n", "utf8");
    git(repoDir, "add", "README.md");
    git(repoDir, "commit", "-m", "init");
    git(repoDir, "worktree", "add", "-b", "issue-42", worktreeDir);

    await writeFile(path.join(tempDir, "resolver.json"), `${JSON.stringify(makeResolverOutput())}\n`, "utf8");
    const result = await runNode(["--input", path.join(tempDir, "resolver.json")], { cwd: worktreeDir });
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
    const envelope = JSON.parse(result.stdout.trim());
    assert.equal(envelope.cwd, realpathSync(worktreeDir).replace(/\\/g, "/"),
      `cwd must be the existing worktree root, got ${envelope.cwd}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// CLI execution
// ---------------------------------------------------------------------------

test("build-handoff-envelope --help prints usage and exits 0", async () => {
  const result = await runNode(["--help"]);
  assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /build-handoff-envelope\.mjs/);
  assert.match(result.stdout, /--input/);
  assert.match(result.stdout, /--gate-state/);
  assert.match(result.stdout, /--repo/);
});

test("build-handoff-envelope -h prints usage and exits 0", async () => {
  const result = await runNode(["-h"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--input/);
});

test("build-handoff-envelope exits 1 without --input", async () => {
  const result = await runNode([]);
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stderr.trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /--input.*is required/i);
  assert.equal(parsed.hint, "run with --help for usage");
});

test("build-handoff-envelope exits 1 for unknown flag", async () => {
  const result = await runNode(["--bogus"]);
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stderr.trim());
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, "Unknown argument: --bogus");
  assert.equal(parsed.hint, "run with --help for usage");
});

test("build-handoff-envelope builds envelope from resolver output", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const inputPath = await writeTempJson(tempDir, "resolver.json", makeResolverOutput());

    const result = await runNode(["--input", inputPath, "--repo", "owner/test-repo"]);
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
    assert.equal(result.stderr, "");

    const envelope = JSON.parse(result.stdout.trim());
    assert.equal(envelope.handoffVersion, 1);
    assert.ok(typeof envelope.gateState.derivedAt === "string", "should have derivedAt");
    assert.equal(envelope.target.kind, "issue");
    assert.equal(envelope.target.issue, 42);
    assert.equal(envelope.target.repo, "owner/test-repo");
    assert.ok(Array.isArray(envelope.acceptance.criteria), "should have acceptance.criteria");
    assert.ok(Array.isArray(envelope.stopRules), "should have stopRules");
    assert.ok(typeof envelope.nextAction === "string", "should have nextAction");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope accepts a needs_reconcile result with no selected strategy", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-reconcile-"));
  try {
    const resolverOutput = makeResolverOutput({
      bundleKind: "needs_reconcile",
      selectedStrategy: "none",
      nextAction: "Complete or explicitly skip the required post-run behavioral retrospective before starting or resuming the next dev-loop run.",
      bundle: {
        ...makeResolverOutput().bundle,
        bundleKind: "needs_reconcile",
        routeKind: "needs_reconcile",
        selectedGate: "fail_closed_reconcile",
        selectedStrategy: null,
        loopState: "unknown",
        nextAction: "Complete or explicitly skip the required post-run behavioral retrospective before starting or resuming the next dev-loop run.",
      },
    });
    const inputPath = await writeTempJson(tempDir, "resolver.json", resolverOutput);

    const result = await runNode(["--input", inputPath, "--repo", "owner/test-repo"]);
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
    const envelope = JSON.parse(result.stdout.trim());
    assert.equal(envelope.currentGate, "fail_closed_reconcile");
    assert.equal(envelope.routeKind, "needs_reconcile");
    assert.equal(envelope.selectedStrategy, null);
    assert.equal(envelope.nextAction, "Complete or explicitly skip the required post-run behavioral retrospective before starting or resuming the next dev-loop run.");
    assert.ok(envelope.stopRules.includes("reconcile"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope accepts gate state via --gate-state", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const inputPath = await writeTempJson(tempDir, "resolver.json", makeResolverOutput());
    const gateState = JSON.stringify({
      currentHeadSha: "deadbeef",
      ciStatus: "success",
      unresolvedThreadCount: 3,
      copilotRoundCount: 2,
    });

    const result = await runNode([
      "--input", inputPath,
      "--repo", "owner/test-repo",
      "--gate-state", gateState,
    ]);
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);

    const envelope = JSON.parse(result.stdout.trim());
    assert.equal(envelope.gateState.currentHeadSha, "deadbeef");
    assert.equal(envelope.gateState.ciStatus, "success");
    assert.equal(envelope.gateState.unresolvedThreadCount, 3);
    assert.equal(envelope.gateState.copilotRoundCount, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope emits error JSON for invalid --input file", async () => {
  const result = await runNode([
    "--input", "/nonexistent/path/to/resolver.json",
    "--repo", "owner/test-repo",
  ]);
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stderr.trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /^ENOENT\b.*resolver\.json/);
});

test("build-handoff-envelope emits error JSON for malformed JSON input", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const badPath = path.join(tempDir, "bad.json");
    await writeFile(badPath, "not valid json", "utf8");

    const result = await runNode(["--input", badPath, "--repo", "owner/test-repo"]);
    assert.equal(result.code, 1);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "Invalid JSON input");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope passes --overrides into the envelope", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const inputPath = await writeTempJson(tempDir, "resolver.json", makeResolverOutput());
    const overrides = JSON.stringify({ mergeAuthorized: true });

    const result = await runNode([
      "--input", inputPath,
      "--repo", "owner/test-repo",
      "--overrides", overrides,
    ]);
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);

    const envelope = JSON.parse(result.stdout.trim());
    assert.deepEqual(envelope.overrides, { mergeAuthorized: true });
    assert.equal(envelope.target.repo, "owner/test-repo");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope emits flag-specific error for malformed --gate-state JSON", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const inputPath = await writeTempJson(tempDir, "resolver.json", makeResolverOutput());

    const result = await runNode([
      "--input", inputPath,
      "--repo", "owner/test-repo",
      "--gate-state", "not valid json",
    ]);
    assert.equal(result.code, 1);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /--gate-state/,
      `error should mention --gate-state, got: ${parsed.error}`);
    assert.equal(parsed.hint, "run with --help for usage");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope emits flag-specific error for malformed --overrides JSON", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const inputPath = await writeTempJson(tempDir, "resolver.json", makeResolverOutput());

    const result = await runNode([
      "--input", inputPath,
      "--repo", "owner/test-repo",
      "--overrides", "not valid json",
    ]);
    assert.equal(result.code, 1);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /--overrides/,
      `error should mention --overrides, got: ${parsed.error}`);
    assert.equal(parsed.hint, "run with --help for usage");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope emits actionable error when auto-detected repo slug is missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const inputPath = await writeTempJson(tempDir, "resolver.json", makeResolverOutput());

    // No --repo and an origin that is not a github.com remote: the trust-config read resolves, the slug does not.
    const repoDir = path.join(tempDir, "repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(repoDir, { recursive: true });
    initGitFixture(repoDir, { branch: "main" });
    addLocalOrigin(repoDir);

    const result = await runNode(["--input", inputPath], { cwd: repoDir });
    assert.equal(result.code, 1, `expected exit 1, got ${result.code} stdout:${result.stdout} stderr:${result.stderr}`);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /^Repository slug could not be resolved\. Pass --repo <owner\/name>/,
      `error should mention --repo or origin, got: ${parsed.error}`);
    assert.equal(parsed.hint, "run with --help for usage");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope auto-detects repo slug from git remote origin", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  const repoDir = path.join(tempDir, "repo");
  try {
    await writeFile(path.join(tempDir, "resolver.json"), `${JSON.stringify(makeResolverOutput())}\n`, "utf8");

    // Create a temp git repo with a remote origin
    const { mkdir } = await import("node:fs/promises");
    await mkdir(repoDir, { recursive: true });
    initGitFixture(repoDir, { remote: "https://github.com/owner/test-repo.git", branch: "main" });

    const result = await runNode(["--input", path.join(tempDir, "resolver.json")], { cwd: repoDir });
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);

    const envelope = JSON.parse(result.stdout.trim());
    assert.equal(envelope.target.repo, "owner/test-repo",
      `expected owner/test-repo, got ${envelope.target.repo}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("build-handoff-envelope refuses a startup output carrying bundle.configError", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "build-handoff-envelope-"));
  try {
    const configError = { reason: "config_load_failed", errors: ["bad key"], unknownKeys: [], runningVersion: null, checkoutVersion: null };
    const input = makeResolverOutput({ bundle: { repoSlug: "owner/repo", configError } });
    await writeFile(path.join(tempDir, "resolver.json"), `${JSON.stringify(input)}\n`, "utf8");
    const result = await runNode(["--input", path.join(tempDir, "resolver.json"), "--repo", "owner/repo"]);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr.trim()).code, "config_load_failed");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
