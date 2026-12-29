import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "bun:test";
import { runGitFixture, runNode as runNodeHelper, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";

import { checkBaseFreshness, parseRemoteFreshnessGuardCliArgs, runCli, staleBaseReason } from "../../scripts/loop/pre-write-remote-freshness-guard.mts";
import { formatCliError } from "../../scripts/lib/format-cli-error.mts";

const scriptPath = path.resolve("scripts/loop/pre-write-remote-freshness-guard.mts");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

async function writeGitStub(tempDir, { commits = [], logFile } = {}) {
  const gitPath = path.join(tempDir, "git");
  const commitOutput = commits.length > 0 ? `${commits.join("\n")}\n` : "";

  await writeFile(
    gitPath,
    [
      "#!/usr/bin/env node",
      "import { appendFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const joined = args.join(' ');",
      "if (process.env.FRESHNESS_GUARD_LOG_FILE) {",
      "  appendFileSync(process.env.FRESHNESS_GUARD_LOG_FILE, `${joined}\\n`);",
      "}",
      "if (args[0] === 'fetch' && args[1] === 'origin' && typeof args[2] === 'string') {",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'log' && typeof args[1] === 'string' && args[2] === '--oneline') {",
      `  process.stdout.write(${JSON.stringify(commitOutput)});`,
      "  process.exit(0);",
      "}",
      "process.stderr.write(`unexpected git args: ${joined}\\n`);",
      "process.exit(1);",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(gitPath, 0o755);

  return {
    ...process.env,
    FRESHNESS_GUARD_LOG_FILE: logFile,
    PATH: `${tempDir}${path.delimiter}${process.env.PATH}`,
  };
}

test("parseRemoteFreshnessGuardCliArgs rejects missing --branch", () => {
  assert.throws(() => parseRemoteFreshnessGuardCliArgs([]), /--branch <name> or --base <name> is required/u);
});

test("parseRemoteFreshnessGuardCliArgs parses --branch", () => {
  const options = parseRemoteFreshnessGuardCliArgs(["--branch", "copilot/a"]);
  assert.equal(options.branch, "copilot/a");
  assert.equal(options.help, false);
});

test("freshness guard exits 0 when remote branch is up to date", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "freshness-guard-test-"));
  const logFile = path.join(tempDir, "git.log");

  try {
    const env = await writeGitStub(tempDir, { commits: [], logFile });
    const result = await runNode(["--branch", "copilot/expected"], { env });

    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout.trim());
    assert.deepEqual(parsed, { ok: true, status: "up_to_date" });

    const gitLog = await readFile(logFile, "utf8");
    assert.equal(gitLog.trim(), "fetch origin copilot/expected\nlog HEAD..origin/copilot/expected --oneline".trim());
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("freshness guard exits non-zero with remote_ahead commits list", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "freshness-guard-test-"));
  const logFile = path.join(tempDir, "git.log");

  try {
    const env = await writeGitStub(tempDir, {
      commits: ["abc1234 add guard", "def5678 fix tests"],
      logFile,
    });
    const result = await runNode(["--branch", "copilot/expected"], { env });

    assert.equal(result.code, 1);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "remote_ahead");
    assert.deepEqual(parsed.newCommits, ["abc1234 add guard", "def5678 fix tests"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("freshness guard exits non-zero with usage when --branch is missing", async () => {
  const result = await runNode([]);
  assert.equal(result.code, 1);

  const parsed = JSON.parse(result.stderr.trim());
  assert.equal(parsed.ok, false);
  assert.ok(/required/i.test(parsed.error));
  assert.equal(parsed.hint, "run with --help for usage");
});

test("parseRemoteFreshnessGuardCliArgs --help returns help flag", () => {
  const options = parseRemoteFreshnessGuardCliArgs(["--help"]);
  assert.equal(options.help, true);
});

test("parseRemoteFreshnessGuardCliArgs -h returns help flag", () => {
  const options = parseRemoteFreshnessGuardCliArgs(["-h"]);
  assert.equal(options.help, true);
});

test("parseRemoteFreshnessGuardCliArgs rejects unknown argument", () => {
  assert.throws(() => parseRemoteFreshnessGuardCliArgs(["--unknown-flag"]), /Unknown argument/i);
});

test("parseRemoteFreshnessGuardCliArgs rejects flag-like value for --branch", () => {
  assert.throws(
    () => parseRemoteFreshnessGuardCliArgs(["--branch", "--other-flag"]),
    /Missing value for --branch/i,
  );
});

test("freshness guard exits 0 and prints usage with --help", async () => {
  const result = await runNode(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--branch/);
});

test("freshness guard exits 0 and prints usage with -h", async () => {
  const result = await runNode(["-h"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /--branch/);
});

test("freshness guard exits non-zero with structured error for unknown argument", async () => {
  const result = await runNode(["--unexpected-arg"]);
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stderr.trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Unknown argument/i);
});

test("freshness guard runCli rejects when git command does not exist (ENOENT)", async () => {
  const out = { write: () => {} };
  const err = { write: () => {} };

  await assert.rejects(
    () =>
      runCli(["--branch", "main"], {
        stdout: out,
        stderr: err,
        gitCommand: "this-binary-does-not-exist-xyz",
      }),
    (e) => {
      assert.ok(e instanceof Error);
      return true;
    },
  );
});

test("freshness guard runCli rejects when git exits non-zero with empty stderr", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "freshness-guard-err-"));
  try {
    const gitPath = path.join(tempDir, "git");
    await writeFile(
      gitPath,
      [
        "#!/usr/bin/env node",
        "process.exit(2);",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(gitPath, 0o755);
    const env = { ...process.env, PATH: `${tempDir}${path.delimiter}${process.env.PATH}` };
    const out = { write: () => {} };
    const err = { write: () => {} };

    await assert.rejects(
      () => runCli(["--branch", "main"], { stdout: out, stderr: err, env }),
      (e) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /exited with code/i);
        return true;
      },
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("parseRemoteFreshnessGuardCliArgs rejects single-dash flag-like value for --branch", () => {
  assert.throws(
    () => parseRemoteFreshnessGuardCliArgs(["--branch", "-x"]),
    /Missing value for --branch/i,
  );
});

// Issue 2885: real throwaway repos with a bare origin; origin/main advances after the branch forked.
async function makeStaleBaseFixture({ advance }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "freshness-base-"));
  const g = runGitFixture;
  const origin = path.join(root, "origin.git");
  const other = path.join(root, "other");
  const clone = path.join(root, "clone");
  g(root, ["init", "-q", "--bare", "-b", "main", origin]);
  g(root, ["clone", "-q", origin, other]);
  for (const dir of [other]) { g(dir, ["config", "user.email", "t@example.com"]); g(dir, ["config", "user.name", "t"]); }
  await writeFile(path.join(other, "a.txt"), "a\n");
  g(other, ["add", "a.txt"]);
  g(other, ["commit", "-qm", "init"]);
  g(other, ["push", "-q", "origin", "main"]);
  g(root, ["clone", "-q", origin, clone]);
  g(clone, ["config", "user.email", "t@example.com"]);
  g(clone, ["config", "user.name", "t"]);
  g(clone, ["checkout", "-q", "-b", "feature"]);
  await writeFile(path.join(clone, "b.txt"), "b\n");
  g(clone, ["add", "b.txt"]);
  g(clone, ["commit", "-qm", "feature"]);
  if (advance) {
    await writeFile(path.join(other, "c.txt"), "c\n");
    g(other, ["add", "c.txt"]);
    g(other, ["commit", "-qm", "newer base commit"]);
    g(other, ["push", "-q", "origin", "main"]);
  }
  return { root, clone };
}

test("checkBaseFreshness passes with no warning when the branch contains origin/<base>", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: false });
  try {
    assert.deepEqual(await checkBaseFreshness({ base: "main", cwd: clone }), { ok: true, status: "base_current", base: "main" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness refuses a behind-base branch, names the newer commit and the foreign file", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  try {
    const result = await checkBaseFreshness({ base: "main", cwd: clone });
    assert.equal(result.ok, false);
    assert.equal(result.error, "base_stale_integrate_first");
    assert.equal(result.newerCommits.length, 1);
    assert.match(result.newerCommits[0], /newer base commit/u);
    // c.txt differs from origin/main two-dot but the branch never touched it.
    assert.deepEqual(result.foreignFiles, ["c.txt"]);
    assert.match(result.remedy, /resolve-pr-conflicts\.mjs/u);
    assert.match(result.remedy, /Never force-push/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness returns a recovery that quotes the base, names the actor and the next step", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  try {
    runGitFixture(clone, ["fetch", "-q", "origin"]);
    runGitFixture(clone, ["push", "-q", "origin", "refs/remotes/origin/main:refs/heads/release/it's"]);
    const { error, recovery } = await checkBaseFreshness({ base: "release/it's", cwd: clone, trusted: true });
    assert.equal(error, "base_stale_integrate_first");
    assert.equal(recovery, `the dev-loop coordinator runs \`dev-loops-run --repo-root <worktree> scripts/loop/resolve-pr-conflicts.mjs --base 'release/it'\\''s' --push\` in the PR worktree, then re-runs \`loop gate-coordination\` and follows its next action; a gate coordinator hands this refusal back`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runCli --base exits nonzero when the base is stale", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  const saved = process.exitCode;
  try {
    const sink = { write: () => {} };
    const result = await runCli(["--base", "main"], { stdout: sink, stderr: sink, cwd: clone });
    assert.equal(result.error, "base_stale_integrate_first");
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness judges the head option, not the checkout HEAD, and fails closed on an unresolvable head", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  try {
    const g = (args) => runGitFixture(clone, args);
    const staleHead = g(["rev-parse", "HEAD"]);
    g(["fetch", "-q", "origin"]);
    g(["-c", "user.email=t@example.com", "-c", "user.name=t", "merge", "-q", "--no-edit", "origin/main"]);
    // The checkout HEAD now contains origin/main; only the named head is stale.
    assert.equal((await checkBaseFreshness({ base: "main", cwd: clone })).ok, true);
    const stale = await checkBaseFreshness({ base: "main", head: staleHead, cwd: clone });
    assert.equal(stale.error, "base_stale_integrate_first");
    assert.equal((await checkBaseFreshness({ base: "main", head: g(["rev-parse", "HEAD"]), cwd: clone })).ok, true);
    for (const head of ["0123456789abcdef0123456789abcdef01234567", "--output=x", "not-a-sha"]) {
      assert.equal((await checkBaseFreshness({ base: "main", head, cwd: clone })).error, "base_head_unresolved", head);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness with fetch: false compares the existing origin ref and fetches nothing", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  try {
    const before = runGitFixture(clone, ["rev-parse", "refs/remotes/origin/main"]);
    assert.equal((await checkBaseFreshness({ base: "main", cwd: clone, fetch: false })).ok, true);
    assert.equal(runGitFixture(clone, ["rev-parse", "refs/remotes/origin/main"]), before);
    assert.equal((await checkBaseFreshness({ base: "main", cwd: clone })).error, "base_stale_integrate_first");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness normalizes every origin spelling of the base and rejects non-branch values with a typed error", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: false });
  try {
    runGitFixture(clone, ["remote", "add", "upstream", "/nonexistent"]);
    for (const base of ["main", "origin/main", "refs/heads/main", "refs/remotes/origin/main"]) {
      assert.deepEqual(await checkBaseFreshness({ base, cwd: clone }), { ok: true, status: "base_current", base: "main" }, base);
    }
    runGitFixture(clone, ["push", "-q", "origin", "HEAD:refs/heads/release/1.0"]);
    assert.equal((await checkBaseFreshness({ base: "release/1.0", cwd: clone })).ok, true);
    for (const base of ["HEAD~1", "refs/heads/refs/heads/main", "origin/origin/main", "upstream/main", "a".repeat(40)]) {
      const result = await checkBaseFreshness({ base, cwd: clone });
      assert.equal(result.error, "base_not_origin_branch", base);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness treats a hex-only branch name as a branch and fetches it", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: false });
  try {
    // No such origin branch: an abbreviated SHA (4-6 or 7+ hex) is unchecked, not a fetch failure.
    for (const base of ["abc12", "beef", "deadbeef"]) assert.equal((await checkBaseFreshness({ base, cwd: clone })).error, "base_not_origin_branch", base);
    for (const base of ["beef", "deadbeef"]) {
      runGitFixture(clone, ["push", "-q", "origin", `HEAD:refs/heads/${base}`]);
      assert.equal((await checkBaseFreshness({ base, cwd: clone })).ok, true, base);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness classifies a full-length SHA as unchecked without a fetch", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "freshness-sha-"));
  try {
    const stub = path.join(dir, "git");
    await writeFile(stub, "#!/bin/sh\nexit 1\n");
    await chmod(stub, 0o755);
    for (const base of ["a".repeat(40), "b".repeat(64)]) {
      assert.equal((await checkBaseFreshness({ base, cwd: dir, gitCommand: stub })).error, "base_not_origin_branch", base);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkBaseFreshness ignores an inherited GIT_DIR and reports the cwd repository", async () => {
  const stale = await makeStaleBaseFixture({ advance: true });
  const current = await makeStaleBaseFixture({ advance: false });
  try {
    const env = { ...process.env, GIT_DIR: path.join(current.clone, ".git"), GIT_WORK_TREE: current.clone };
    const result = await checkBaseFreshness({ base: "main", cwd: stale.clone, env });
    assert.equal(result.error, "base_stale_integrate_first");
  } finally {
    await rm(stale.root, { recursive: true, force: true });
    await rm(current.root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness maps a hung fetch to base_fetch_failed within the timeout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "freshness-hang-"));
  try {
    const stub = path.join(dir, "git");
    await writeFile(stub, "#!/bin/sh\ncase \"$1\" in fetch) exec sleep 30;; *) exit 0;; esac\n");
    await chmod(stub, 0o755);
    const started = Date.now();
    const result = await checkBaseFreshness({ base: "main", cwd: dir, gitCommand: stub, fetchTimeoutMs: 200 });
    assert.equal(result.error, "base_fetch_failed");
    assert.match(result.message, /timed out/u);
    assert.ok(Date.now() - started < 10_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkBaseFreshness returns a typed base_fetch_failed error when the fetch fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "freshness-nofetch-"));
  try {
    runGitFixture(root, ["init", "-q"]);
    const result = await checkBaseFreshness({ base: "main", cwd: root });
    assert.equal(result.ok, false);
    assert.equal(result.error, "base_fetch_failed");
    assert.equal(result.base, "main");
    assert.equal(typeof result.message, "string");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseRemoteFreshnessGuardCliArgs rejects --branch together with --base", () => {
  assert.throws(() => parseRemoteFreshnessGuardCliArgs(["--branch", "a", "--base", "b"]), /mutually exclusive/u);
});

test("checkBaseFreshness retries a ref-lock fetch failure and then reports base_current", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "freshness-lock-"));
  try {
    const stub = path.join(dir, "git");
    const marker = path.join(dir, "locked-once");
    await writeFile(stub, `#!/bin/sh\ncase "$1" in fetch) if [ ! -e "${marker}" ]; then : > "${marker}"; echo "fatal: cannot lock ref 'refs/remotes/origin/main'" >&2; exit 1; fi;; esac\nexit 0\n`);
    await chmod(stub, 0o755);
    assert.deepEqual(await checkBaseFreshness({ base: "main", cwd: dir, gitCommand: stub }), { ok: true, status: "base_current", base: "main" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkBaseFreshness accepts @ inside a branch name, rejects @{ and a bare @, and trusts a baseRefName with a remote-named segment", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: false });
  try {
    runGitFixture(clone, ["remote", "add", "upstream", "/nonexistent"]);
    for (const base of ["team@v2", "release@2"]) {
      runGitFixture(clone, ["push", "-q", "origin", `HEAD:refs/heads/${base}`]);
      assert.deepEqual(await checkBaseFreshness({ base, cwd: clone }), { ok: true, status: "base_current", base }, base);
    }
    for (const base of ["a@{1}", "@"]) assert.equal((await checkBaseFreshness({ base, cwd: clone })).error, "base_not_origin_branch", base);
    runGitFixture(clone, ["push", "-q", "origin", "HEAD:refs/heads/upstream/x"]);
    assert.equal((await checkBaseFreshness({ base: "upstream/x", cwd: clone })).error, "base_not_origin_branch");
    assert.deepEqual(await checkBaseFreshness({ base: "upstream/x", trusted: true, cwd: clone }), { ok: true, status: "base_current", base: "upstream/x" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkBaseFreshness judges refs/remotes/origin/<base>, not a same-named tag", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  try {
    runGitFixture(clone, ["tag", "origin/main", "HEAD"]);
    const result = await checkBaseFreshness({ base: "main", cwd: clone });
    assert.equal(result.error, "base_stale_integrate_first");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staleBaseReason derives the default branch from the full origin/HEAD ref, even with a local branch named origin/main", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: true });
  try {
    const bases = [];
    const check = async ({ base }) => { bases.push(base); return { ok: true }; };
    const head = runGitFixture(clone, ["rev-parse", "HEAD"]);
    runGitFixture(clone, ["branch", "origin/main"]);
    assert.match(await staleBaseReason({ head, cwd: clone }), /^base_stale_integrate_first: .* does not contain origin\/main;/u);
    await staleBaseReason({ head, cwd: clone, check });
    runGitFixture(clone, ["push", "-q", "origin", "HEAD:refs/heads/release/1.x"]);
    runGitFixture(clone, ["fetch", "-q", "origin"]);
    runGitFixture(clone, ["remote", "set-head", "origin", "release/1.x"]);
    await staleBaseReason({ head, cwd: clone, check });
    assert.deepEqual(bases, ["main", "release/1.x"]);
    // A symbolic ref outside refs/remotes/origin/ yields no base.
    runGitFixture(clone, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/upstream/main"]);
    assert.equal(await staleBaseReason({ head, cwd: clone, check }), null);
    assert.equal(bases.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staleBaseReason shows the first 5 newer commits and counts the rest", async () => {
  const newerCommits = Array.from({ length: 7 }, (_, i) => `c${i} commit ${i}`);
  const check = async ({ base }) => ({ ok: false, error: "base_stale_integrate_first", base, newerCommits, foreignFiles: [], remedy: "R" });
  const reason = await staleBaseReason({ base: "main", head: "h", cwd: ".", check });
  assert.ok(reason.includes("c4 commit 4 (+2 more). R"));
  assert.ok(!reason.includes("c5 commit 5"));
});

test("checkBaseFreshness fetches a trusted origin/-prefixed or 40-hex baseRefName", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: false });
  try {
    const hex = "a".repeat(40);
    for (const base of ["origin/release", hex]) {
      runGitFixture(clone, ["push", "-q", "origin", `HEAD:refs/heads/${base}`]);
      assert.deepEqual(await checkBaseFreshness({ base, trusted: true, cwd: clone }), { ok: true, status: "base_current", base }, base);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("staleBaseReason propagates an unexpected checker failure instead of proceeding", async () => {
  const check = async () => { throw new Error("checker blew up"); };
  await assert.rejects(staleBaseReason({ base: "main", head: "abc", cwd: process.cwd(), check }), /checker blew up/u);
});

for (const [name, line, recoverable] of [
  ["a denied FETCH_HEAD", "error: cannot open '/r/.git/worktrees/wt/FETCH_HEAD': Operation not permitted", true],
  ["a network error", "fatal: unable to access 'https://example.test/r.git/': Could not resolve host", false],
  ["another error on FETCH_HEAD", "error: cannot open '/r/.git/worktrees/wt/FETCH_HEAD': No space left on device", false],
]) {
  test(`checkBaseFreshness ${recoverable ? "adds the operator recovery for" : "adds no recovery for"} ${name}`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "freshness-denied-"));
    try {
      const stub = path.join(dir, "git");
      await writeFile(stub, `#!/bin/sh\ncat >&2 <<'EOF'\n${line}\nEOF\nexit 1\n`);
      await chmod(stub, 0o755);
      const result = await checkBaseFreshness({ base: "main", cwd: dir, gitCommand: stub, trusted: true });
      const { recovery, ...rest } = result;
      assert.deepEqual(rest, { ok: false, error: "base_fetch_failed", base: "main", message: line });
      assert.equal(Object.hasOwn(result, "recovery"), recoverable);
      if (recoverable) {
        assert.match(recovery, /^operator: /u);
        assert.ok(recovery.includes("With this setting, a sandboxed Codex session can also change the Git hooks and the Git configuration of the repository."));
        assert.ok(recovery.includes('sandbox_workspace_write.writable_roots to ["<repo>/.git","<repo>/.git/worktrees/<name>"]'));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const [name, line, recoverable] of [
  ["a denied FETCH_HEAD", "error: cannot open '/r/.git/worktrees/wt/FETCH_HEAD': Operation not permitted", true],
  ["a network error", "fatal: unable to access 'https://example.test/r.git/': Could not resolve host", false],
]) {
  test(`runCli --branch ${recoverable ? "adds the operator recovery for" : "adds no recovery for"} ${name} under a non-English caller locale`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "freshness-branch-denied-"));
    try {
      // The fetch prints the English text under the C locale only, as a translated git would not.
      const stub = path.join(dir, "git");
      await writeFile(stub, `#!/bin/sh\nif [ "$LC_ALL" = C ] && [ "$LANGUAGE" = C ]; then cat >&2 <<'EOF'\n${line}\nEOF\nelse echo 'Vorgang nicht zulassig' >&2\nfi\nexit 1\n`);
      await chmod(stub, 0o755);
      const env = { ...process.env, LC_ALL: "de_DE.UTF-8", LANGUAGE: "de" };
      await assert.rejects(runCli(["--branch", "main"], { cwd: dir, env, gitCommand: stub }), (error) => {
        assert.equal(error.message, line);
        const printed = JSON.parse(formatCliError(error));
        assert.equal(Object.hasOwn(printed, "recovery"), recoverable);
        if (recoverable) assert.match(printed.recovery, /^operator: .*writable_roots/u);
        return true;
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("freshness guard --branch refuses a branch that origin does not have with remote_branch_missing and a recovery", async () => {
  const { root, clone } = await makeStaleBaseFixture({ advance: false });
  try {
    const result = await runNode(["--branch", "never/it's"], { cwd: clone });
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stderr.trim()), {
      ok: false,
      error: "remote_branch_missing",
      branch: "never/it's",
      recovery: "When this branch has no PR and `git rev-parse --verify --quiet refs/remotes/origin/'never/it'\\''s'` prints nothing, the branch was never pushed: skip only this check and continue with the next step of your route. Otherwise write and push nothing and hand back this refusal; operator: restore the branch on origin or close its PR.",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
