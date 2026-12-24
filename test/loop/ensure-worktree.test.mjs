import assert from "node:assert/strict";
import { afterAll as after, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  branchesDiverged,
  ensureWorktree,
  parseEnsureWorktreeCliArgs,
  runCli,
} from "../../scripts/loop/ensure-worktree.mjs";
import { cleanupWorktree } from "../../scripts/loop/cleanup-worktree.mjs";

// Scrubbed at the PROCESS level, not just the test's own git() helper: the
// module under test (ensureWorktree's installGuard) spawns its own git
// subprocesses with no env override, inheriting process.env — so a
// host-global core.hooksPath/commit.gpgsign=true reaches the SUBJECT, not
// just this file's assertions, and flips guard installation itself.
const PRIOR_GIT_CONFIG = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM };
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
// Restore before Bun reuses this no-isolate worker for another file.
after(() => {
  for (const [key, value] of Object.entries(PRIOR_GIT_CONFIG)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// Scrubbed, not inherited: an ambient DEVLOOPS_ALLOW_MAIN (the guard's own
// documented release/reconcile override) would make the guard-refusal
// assertions below pass for the wrong reason.
const REPO_GIT_ENV = { ...process.env };
delete REPO_GIT_ENV.DEVLOOPS_ALLOW_MAIN;

// A git command runner bound to `cwd`, with test identity pre-configured —
// the "define a git() lambda, then set user.email/user.name" pattern
// repeated at every fixture root below. `cwd` must already be a git repo
// (freshly `init`ed or `clone`d) by the time this runs.
function gitIn(cwd) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: REPO_GIT_ENV });
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  return git;
}

// A real (tiny) git repo with one commit on `main`, so `git worktree add` works.
function makeRepo({ devloops, branch = "main" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "wt-ensure-"));
  execFileSync("git", ["init", "-q", "-b", branch], { cwd: root, encoding: "utf8", env: REPO_GIT_ENV });
  const git = gitIn(root);
  if (devloops) writeFileSync(path.join(root, ".devloops"), devloops);
  else writeFileSync(path.join(root, "README"), "x");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  // A self-referential "origin" so `git fetch origin` succeeds offline.
  git("remote", "add", "origin", root);
  git("fetch", "-q", "origin");
  // Explicit set-head: on git < 2.49 a plain fetch does not create
  // refs/remotes/origin/HEAD, and the guard resolves the default from it.
  git("remote", "set-head", "origin", "--auto");
  return { root, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// A real, SEPARATE origin repo + a clone of it — unlike makeRepo()'s
// self-referential single-repo trick. Needed whenever a test must keep a
// remote branch's ref (or a divergent state) independent of the local repo's
// own history: ensureWorktree's own internal `git fetch --prune` resyncs
// refs/remotes/origin/* from wherever "origin" physically is, and a
// self-referential origin IS the same repo — deleting a local branch there
// deletes it from "origin" too, and re-fetching resyncs (or prunes) any
// remote-only or diverged state a test set up instead of preserving it.
function makeOriginRepo() {
  const tmp = mkdtempSync(path.join(tmpdir(), "wt-ensure-clone-"));
  const originDir = path.join(tmp, "origin");
  execFileSync("git", ["init", "-q", "-b", "main", originDir], { encoding: "utf8", env: REPO_GIT_ENV });
  const originGit = gitIn(originDir);
  originGit("commit", "-q", "--allow-empty", "-m", "init");
  return { tmp, originDir, originGit, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

// Clone `originDir` into `<tmp>/<name>`; a plain clone fetches every branch
// into refs/remotes/origin/* but checks out only the default branch locally —
// exactly the shape "a remote branch exists, no local branch does" needs.
function cloneRepo(tmp, originDir, name = "root") {
  const root = path.join(tmp, name);
  execFileSync("git", ["clone", "-q", originDir, root], { encoding: "utf8", env: REPO_GIT_ENV });
  return { root, git: gitIn(root) };
}

// Create `branch` (optionally at `startPoint`, else the current HEAD) via
// `git`, add one commit, then return to main — the "publish a branch with
// new work" setup repeated across most of the tracked-remote/divergence
// fixtures below. `git` is whichever repo's command runner the branch
// belongs on (`origin.originGit` or a clone's own `git`). Returns the
// branch's resulting sha, which most callers need right after for a
// HEAD/upstream assertion.
function publishBranch(git, branch, message, startPoint) {
  git(...(startPoint === undefined ? ["branch", branch] : ["branch", branch, startPoint]));
  git("checkout", "-q", branch);
  git("commit", "-q", "--allow-empty", "-m", message);
  git("checkout", "-q", "main");
  return git("rev-parse", branch).trim();
}

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

test("parseEnsureWorktreeCliArgs: requires a selector", () => {
  assert.throws(() => parseEnsureWorktreeCliArgs(["--repo-root", "/r"]), /--issue, --pr or --slug/);
});

test("parseEnsureWorktreeCliArgs: rejects two selectors", () => {
  for (const pair of [["--issue", "1", "--pr", "2"], ["--slug", "x", "--issue", "1"], ["--slug", "x", "--pr", "2"], ["--slug", "", "--pr", "2"]]) {
    assert.throws(
      () => parseEnsureWorktreeCliArgs(["--repo-root", "/r", ...pair]),
      /exactly one of --issue, --pr or --slug/,
    );
  }
});

test("parseEnsureWorktreeCliArgs: --slug is kept verbatim, an empty or missing value included", () => {
  assert.equal(parseEnsureWorktreeCliArgs(["--repo-root", "/r", "--slug", "x"]).slug, "x");
  assert.equal(parseEnsureWorktreeCliArgs(["--repo-root", "/r", "--slug", ""]).slug, "");
  assert.equal(parseEnsureWorktreeCliArgs(["--repo-root", "/r", "--slug"]).slug, "");
});

test("runCli: a rejected --slug refuses with the recovery and creates no worktree or branch", async () => {
  const repo = makeRepo();
  try {
    for (const slug of ["../x", "a/b", ".x", ""]) {
      await assert.rejects(
        runCli(["--repo-root", repo.root, "--slug", slug]),
        (err) => /invalid slug/.test(err.message) && /matches/.test(err.recovery),
      );
    }
    assert.equal(existsSync(path.join(repo.root, "tmp")), false);
    assert.equal(repo.git("for-each-ref", "--format=%(refname:short)", "refs/heads").trim(), "main");
  } finally {
    repo.cleanup();
  }
});

test("ensure: --slug creates and provisions a worktree that branch cleanup removes", async () => {
  const repo = makeRepo({ devloops: "version: 1\nworktree:\n  entries:\n    - path: secret.env\n      mode: copy\n" });
  try {
    writeFileSync(path.join(repo.root, ".gitignore"), "secret.env\n");
    writeFileSync(path.join(repo.root, "secret.env"), "hi");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "ignore");
    repo.git("fetch", "-q", "origin");

    const res = await ensureWorktree({ repoRoot: repo.root, slug: "x" });
    assert.equal(res.path, path.join(repo.root, "tmp/worktrees/dev-loops/x"));
    assert.equal(res.created, true);
    assert.equal(res.provision.summary.copied, 1);
    assert.equal(res.guard.ok, true);
    assert.equal(res.commitMsgGuard.ok, true);
    const headSha = repo.git("rev-parse", "refs/heads/x").trim();

    cleanupWorktree({ repoRoot: repo.root, branch: "x", headSha });
    assert.equal(existsSync(res.path), false);
  } finally {
    repo.cleanup();
  }
});

test("parseEnsureWorktreeCliArgs: leaves base undefined when --base is omitted (ensureWorktree auto-detects it)", () => {
  const o = parseEnsureWorktreeCliArgs(["--repo-root", "/r", "--issue", "909"]);
  assert.equal(o.base, undefined);
  assert.equal(o.issue, 909);
});

test("parseEnsureWorktreeCliArgs: an explicit --base always wins", () => {
  const o = parseEnsureWorktreeCliArgs(["--repo-root", "/r", "--issue", "909", "--base", "origin/develop"]);
  assert.equal(o.base, "origin/develop");
});

// ---------------------------------------------------------------------------
// Create at the canonical namespaced path + provisioning invoked
// ---------------------------------------------------------------------------

test("ensure: creates at the canonical namespaced path and provisions", async () => {
  const repo = makeRepo({ devloops: "version: 1\nworktree:\n  entries:\n    - path: secret.env\n      mode: copy\n" });
  try {
    // secret.env is GITIGNORED (untracked) — only provisioning can bring it into
    // the fresh worktree, so a non-zero copied count proves provision ran.
    writeFileSync(path.join(repo.root, ".gitignore"), "secret.env\n");
    writeFileSync(path.join(repo.root, "secret.env"), "hi");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "ignore");
    repo.git("fetch", "-q", "origin");

    const res = await ensureWorktree({ repoRoot: repo.root, issue: 909, base: "origin/main" });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.reused, false);
    assert.equal(res.path, path.join(repo.root, "tmp/worktrees/dev-loops/issue-909"));
    assert.ok(existsSync(res.path), "worktree dir exists");
    // provision summary present; copyOnInit brought the gitignored file in.
    assert.ok(res.provision && typeof res.provision.summary === "object");
    assert.equal(res.provision.summary.copied, 1);
    assert.equal(readFileSync(path.join(res.path, "secret.env"), "utf8"), "hi");
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Base branch resolution (#1368): unset --base auto-detects the repo's real
// default branch instead of a hardcoded "origin/main"; an explicit --base
// (as the resolver/skill injects for a configured workflow.baseBranch) wins.
// ---------------------------------------------------------------------------

test("ensure: no --base auto-detects the repo's real default branch (unset-config no-regression)", async () => {
  const repo = makeRepo();
  try {
    // makeRepo() creates the repo on "main" — auto-detect must land on
    // "origin/main", the same value the old hardcoded default always used.
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1368 });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    // Regression-catch the missing origin/ prefix: the auto-detected default must
    // be the origin/-prefixed ref, not a bare local "main". (A self-referential
    // origin re-syncs origin/main to local main on every fetch, so a SHA compare
    // can't distinguish them — assert the resolved base ref directly.)
    assert.equal(res.base, "origin/main", "auto-detected default base must be origin/-prefixed");
  } finally {
    repo.cleanup();
  }
});

test("ensure: an explicit --base (a configured workflow.baseBranch) wins over auto-detect", async () => {
  const repo = makeRepo();
  try {
    // A second branch simulating a configured integration branch, distinct
    // from the repo's actual default ("main") that auto-detect would pick.
    // Re-fetch so origin/spike/... exists, mirroring the real `origin/<baseBranch>`
    // ref the resolver injects via an explicit --base.
    repo.git("branch", "spike/shakapacker-to-vite");
    repo.git("fetch", "-q", "origin");
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1369, base: "origin/spike/shakapacker-to-vite" });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    // Confirm the worktree was actually created off the explicit base, not
    // the auto-detected default.
    const log = repo.git("-C", res.path, "log", "-1", "--format=%H");
    const baseLog = repo.git("log", "-1", "--format=%H", "spike/shakapacker-to-vite");
    assert.equal(log, baseLog);
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Reuse is idempotent
// ---------------------------------------------------------------------------

test("ensure: reuse is idempotent (second call reuses, no error)", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 5 });
    assert.equal(first.created, true);
    const second = await ensureWorktree({ repoRoot: repo.root, issue: 5 });
    assert.equal(second.created, false);
    assert.equal(second.reused, true);
    assert.equal(second.path, first.path);
    // MUST-FIX regression: branchOrigin/diverged used to be emitted only on
    // the create path — deleting them from the reuse return left this whole
    // suite green while a persisting diverged state vanished on re-run.
    assert.equal(second.branchOrigin, "reused-local");
    assert.equal(second.diverged, undefined);
    assert.equal(second.baseSync, undefined);
    // `guard` is documented as always present on BOTH the create and reuse
    // paths — deleting installGuard's call on the reuse branch would leave
    // this whole suite green while breaking that contract.
    assert.equal(second.guard.ok, true);
    assert.deepEqual(second.guard.refreshed, ["pre-commit", "pre-merge-commit", "pre-push"]);
    // MUST-FIX regression (issue #1869): commitMsgGuard is documented as
    // always present on BOTH the create and reuse paths — deleting
    // installCommitMsgGuardForRoot's call on either return site would leave
    // this whole suite green while silently dropping the commit-message
    // contract guard from every reused worktree.
    assert.equal(first.commitMsgGuard.ok, true);
    assert.equal(first.commitMsgGuard.installed, true);
    assert.equal(second.commitMsgGuard.ok, true);
    assert.equal(second.commitMsgGuard.refreshed, true);
    assert.equal("requireClaudeSession" in second.commitMsgGuard, false);
  } finally {
    repo.cleanup();
  }
});

// MUST-FIX regression: no test asserted diverged on the REUSE path, so
// deleting the reuse-path divergence check entirely left the suite green.
test("ensure: an already-existing worktree being reused reports a divergence on its local branch too", async () => {
  const origin = makeOriginRepo();
  try {
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    const first = await ensureWorktree({ repoRoot: root, issue: 4001 });
    assert.equal(first.created, true);
    assert.equal(first.branchOrigin, "created-from-base");

    // Publish issue-4001 on the remote at a DIFFERENT commit — a genuine
    // fork from the local branch the worktree already created, forked from
    // the SAME base commit as the local branch (init).
    const remoteSha = publishBranch(origin.originGit, "issue-4001", "remote-side rewrite", "HEAD");

    // Advance the LOCAL branch too, so it is a genuine, mutually-unreachable fork.
    // --no-verify: this commit exercises divergence detection, not the
    // commit-msg guard ensureWorktree also installed here (issue #1869).
    execFileSync("git", ["commit", "-q", "--no-verify", "--allow-empty", "-m", "local-side work"], { cwd: first.path, encoding: "utf8", env: REPO_GIT_ENV });
    const localSha = git("-C", first.path, "rev-parse", "HEAD").trim();

    const second = await ensureWorktree({ repoRoot: root, issue: 4001 }); // hits the REUSE path
    assert.equal(second.ok, true);
    assert.equal(second.created, false);
    assert.equal(second.reused, true);
    assert.equal(second.branchOrigin, "reused-local");
    assert.deepEqual(second.diverged, { remoteRef: "origin/issue-4001", local: localSha, remote: remoteSha });
  } finally {
    origin.cleanup();
  }
});

// WFN: a DETACHED-HEAD worktree at the path (this repo's ui-review
// pinPrHead detaches one via `git checkout --detach`) used to pass the
// `existing.branch &&` conflict guard and get labeled "reused-local" —
// even a fabricated diverged report — for a branch it is not even on.
test("ensure: a DETACHED-HEAD worktree at the path is reused as-is, never fabricating reused-local/diverged", async () => {
  const repo = makeRepo();
  try {
    const target = path.join(repo.root, "tmp/worktrees/dev-loops/issue-4002");
    commitBunLock(repo);
    repo.git("worktree", "add", "--detach", target, "main");

    let installs = 0;
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 4002 }, { installDeps: () => { installs += 1; return { ok: true }; } });
    assert.equal(res.ok, true);
    assert.equal(res.created, false);
    assert.equal(res.reused, true);
    assert.equal(res.branchOrigin, "reused-detached");
    assert.equal(res.diverged, undefined);
    assert.equal(res.baseSync, undefined);
    assert.equal(res.base, undefined, "base is only reported on create");
    // MUST-FIX regression (issue #1869): commitMsgGuard must be present on
    // the reused-detached return site too, not just create/reused-local.
    assert.equal(res.commitMsgGuard.ok, true);
    // The reused-detached return site reports the dep refresh after a lockfile change.
    assert.equal(res.deps.ran, true);
    assert.equal(installs, 1);
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Branch conflict at the canonical path is a hard error (no clobber)
// ---------------------------------------------------------------------------

test("ensure: reports a conflict when a different branch occupies the path", async () => {
  const repo = makeRepo();
  try {
    const target = path.join(repo.root, "tmp/worktrees/dev-loops/issue-7");
    // Occupy the canonical path with an unrelated branch.
    repo.git("worktree", "add", "-b", "someone-else", target, "main");
    await assert.rejects(
      ensureWorktree({ repoRoot: repo.root, issue: 7 }),
      /conflict.*someone-else/,
    );
    // The occupying worktree must remain untouched.
    assert.ok(existsSync(target));
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Branch already exists (worktree removed but ref left behind) → reuse the branch
// ---------------------------------------------------------------------------

test("ensure: reuses an existing branch when no worktree occupies it", async () => {
  const repo = makeRepo();
  try {
    // Leave a branch behind without a worktree (the common removed-worktree case):
    // create it, add+remove a worktree so the branch ref survives.
    const stale = path.join(repo.root, "tmp/worktrees/dev-loops/issue-11");
    repo.git("worktree", "add", "-b", "issue-11", stale, "main");
    repo.git("worktree", "remove", "--force", stale);
    repo.git("worktree", "prune");
    assert.ok(!existsSync(stale), "worktree dir gone");
    // Branch ref still exists.
    assert.match(repo.git("rev-parse", "--verify", "--quiet", "refs/heads/issue-11"), /\w/);

    // ensure must attach to the existing branch (no -b), not fail.
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 11 }, { provision: () => ({ ok: true, summary: {} }) });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.path, stale);
    assert.ok(existsSync(stale), "worktree recreated on the existing branch");
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Branch provisioning origin: reuse an existing `origin/<branch>` instead of
// forking a fresh branch off base when no LOCAL branch of that name exists.
// A worktree created off base with a matching remote branch left behind used
// to sit at base with none of the branch's commits, upstream set to base —
// one `git push` away from replacing the remote branch's commits with a copy
// of base.
// ---------------------------------------------------------------------------

test("ensure: neither local nor remote branch exists — created off resolved base (unchanged)", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 2001 });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.branchOrigin, "created-from-base");
    assert.equal(res.base, "origin/main");
    assert.equal(res.diverged, undefined);
  } finally {
    repo.cleanup();
  }
});

test("ensure: local branch already exists — re-attached (unchanged), even alongside a same-SHA origin ref", async () => {
  const repo = makeRepo();
  try {
    const stale = path.join(repo.root, "tmp/worktrees/dev-loops/issue-2002");
    repo.git("worktree", "add", "-b", "issue-2002", stale, "main");
    repo.git("worktree", "remove", "--force", stale);
    repo.git("worktree", "prune");

    const res = await ensureWorktree({ repoRoot: repo.root, issue: 2002 });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.branchOrigin, "reused-local");
    assert.equal(res.base, "issue-2002");
    // makeRepo()'s origin is self-referential, so ensureWorktree's own fetch
    // pulls the just-created local branch into refs/remotes/origin/issue-2002
    // at the SAME sha — same-SHA is not divergence, so this must read undefined
    // rather than proving the origin ref never existed (it does).
    assert.equal(res.diverged, undefined);
  } finally {
    repo.cleanup();
  }
});

test("ensure: origin/<branch> exists, no local branch — tracks the remote tip instead of forking off base", async () => {
  const origin = makeOriginRepo();
  try {
    const remoteSha = publishBranch(origin.originGit, "issue-2003", "remote-only work");

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    assert.equal(branchExistsAt(git, "issue-2003"), false, "clone must not check out the non-default branch locally");

    const res = await ensureWorktree({ repoRoot: root, issue: 2003 });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.branchOrigin, "tracked-remote");
    assert.equal(res.base, "origin/issue-2003");
    assert.equal(res.diverged, undefined);

    // The worktree carries the remote branch's own commit — not a fork off base.
    const worktreeSha = git("-C", res.path, "rev-parse", "HEAD").trim();
    assert.equal(worktreeSha, remoteSha, "worktree tip must be the remote branch's commit, not base");

    // Upstream is the remote branch, never the base branch.
    const upstream = git("-C", res.path, "rev-parse", "--abbrev-ref", "issue-2003@{upstream}").trim();
    assert.equal(upstream, "origin/issue-2003");
  } finally {
    origin.cleanup();
  }
});

// MUST-FIX regression: a slashed --base whose first segment is NOT a real
// remote (the shape workflow.baseBranch documents — "release/1.0") used to
// resolve remoteRef via the UNVALIDATED first segment ("release/<branch>"),
// which never matches anything, so the tracked-remote path was skipped even
// though origin/<branch> genuinely exists — silently reinstating the
// fork-off-base hazard this whole fix exists to close.
test("ensure: a slashed non-remote --base still tracks an existing origin/<branch> (never mis-resolves the remote)", async () => {
  const origin = makeOriginRepo();
  try {
    const remoteSha = publishBranch(origin.originGit, "issue-2006", "remote-only work");
    origin.originGit("branch", "release/1.0");

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);

    const res = await ensureWorktree({ repoRoot: root, issue: 2006, branch: "issue-2006", base: "release/1.0" });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.branchOrigin, "tracked-remote");
    assert.equal(res.base, "origin/issue-2006");
    const worktreeSha = git("-C", res.path, "rev-parse", "HEAD").trim();
    assert.equal(worktreeSha, remoteSha);
  } finally {
    origin.cleanup();
  }
});

// MUST-FIX regression: a fork workflow's --base on a DIFFERENT, real remote
// ("upstream", distinct from "origin") used to consult ONLY that remote for
// the branch lookup — an existing origin/<branch> was invisible, silently
// forking the branch off base with "upstream" as its (wrong) implied world.
// This is the exact clobber state the whole fix exists to prevent.
test("ensure: a fork workflow's --base on a different remote still finds an existing origin/<branch> (never forks off base)", async () => {
  const origin = makeOriginRepo();
  // A second, INDEPENDENT remote that genuinely lacks the branch — unlike
  // origin.originDir, it was never given "issue-4003" at all, mirroring a
  // real upstream that never saw a fork-only branch.
  const upstream = makeOriginRepo();
  try {
    const remoteSha = publishBranch(origin.originGit, "issue-4003", "fork branch work");

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    git("remote", "add", "upstream", upstream.originDir);
    git("fetch", "-q", "upstream");

    const res = await ensureWorktree({ repoRoot: root, issue: 4003, branch: "issue-4003", base: "upstream/main" });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.branchOrigin, "tracked-remote");
    assert.equal(res.base, "origin/issue-4003");
    assert.equal(git("-C", res.path, "rev-parse", "HEAD").trim(), remoteSha);
    assert.equal(git("-C", res.path, "rev-parse", "--abbrev-ref", "issue-4003@{upstream}").trim(), "origin/issue-4003");
  } finally {
    origin.cleanup();
    upstream.cleanup();
  }
});

// WFN regression: the fork-workflow test above only proves fallback-to-origin
// (upstream never has the branch, so candidates.find() lands on origin no
// matter the array order — a REVERSED branchRemoteCandidates would survive
// unnoticed). This proves the PRIORITY order too: when BOTH remotes have the
// branch at genuinely different tips, the base remote (first in priority)
// wins, not origin.
test("ensure: when BOTH the base remote and origin have the branch, the base remote (priority order) wins", async () => {
  const origin = makeOriginRepo();
  const upstream = makeOriginRepo();
  try {
    const originSha = publishBranch(origin.originGit, "issue-4008", "origin-side work");
    const upstreamSha = publishBranch(upstream.originGit, "issue-4008", "upstream-side work");
    assert.notEqual(originSha, upstreamSha, "the two remotes must genuinely differ at the same branch name");

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    git("remote", "add", "upstream", upstream.originDir);
    git("fetch", "-q", "upstream");

    const res = await ensureWorktree({ repoRoot: root, issue: 4008, branch: "issue-4008", base: "upstream/main" });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "tracked-remote");
    assert.equal(res.base, "upstream/issue-4008", "the base remote (priority order) must win over origin");
    assert.equal(git("-C", res.path, "rev-parse", "HEAD").trim(), upstreamSha);
    assert.equal(git("-C", res.path, "rev-parse", "--abbrev-ref", "issue-4008@{upstream}").trim(), "upstream/issue-4008");
  } finally {
    origin.cleanup();
    upstream.cleanup();
  }
});

// WFN regression (#8 in a prior round, now the empty-after-normalization
// fallback was added for --branch but not --base): "origin/" stays truthy
// and used to reach git as the invalid ref "origin/".
test("ensure: a prefix-only --base ('origin/') is treated as unset, falling back to the auto-detected default", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 5001, base: "origin/" });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "created-from-base");
    assert.equal(res.base, "origin/main");
  } finally {
    repo.cleanup();
  }
});

// WFN regression: the emptiness check used a bare normalizeToBareBranch,
// which only strips "origin/"/"refs/*" — a prefix-only --base on a
// NON-origin configured remote ("upstream/") stayed truthy and reached git
// as the invalid ref "upstream/", while --branch's identical check (already
// routed through resolveRemoteAndBranch) handled it correctly.
test("ensure: a prefix-only --base on a non-origin configured remote ('upstream/') is treated as unset too", async () => {
  const origin = makeOriginRepo();
  const upstream = makeOriginRepo();
  try {
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    git("remote", "add", "upstream", upstream.originDir);
    git("fetch", "-q", "upstream");

    const res = await ensureWorktree({ repoRoot: root, issue: 5004, base: "upstream/" });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "created-from-base");
    assert.equal(res.base, "origin/main");
  } finally {
    origin.cleanup();
    upstream.cleanup();
  }
});

// NTH: --branch stripping a configured-remote prefix (not just "origin/") had
// no direct test — only the algorithm's "origin/" case was covered.
test("ensure: --branch strips a NON-origin configured-remote prefix (upstream/feature-x) too", async () => {
  const origin = makeOriginRepo();
  const upstream = makeOriginRepo();
  try {
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    git("remote", "add", "upstream", upstream.originDir);
    git("fetch", "-q", "upstream");

    const res = await ensureWorktree({ repoRoot: root, issue: 5002, branch: "upstream/feature-x" });
    assert.equal(res.ok, true);
    assert.equal(git("-C", res.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature-x");
  } finally {
    origin.cleanup();
    upstream.cleanup();
  }
});

// NTH: --prune's own load-bearing effect had no direct test — a stale
// remote-tracking ref for a since-deleted branch must not survive the fetch
// and get tracked as if the branch still existed.
test("ensure: --prune drops a stale remote-tracking ref for a since-deleted branch, falling back to created-from-base", async () => {
  const origin = makeOriginRepo();
  try {
    origin.originGit("branch", "issue-5003");
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    assert.match(git("rev-parse", "--verify", "--quiet", "refs/remotes/origin/issue-5003").trim(), /\w/);

    // Delete the branch on the remote entirely — the clone's remote-tracking
    // ref is now stale.
    origin.originGit("branch", "-D", "issue-5003");

    const res = await ensureWorktree({ repoRoot: root, issue: 5003 });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "created-from-base", "a --prune fetch must drop the stale ref, not track a deleted branch");
  } finally {
    origin.cleanup();
  }
});

// WFN regression: passing an explicit --branch on BOTH arms never exercised
// --pr's OWN default-branch derivation ("pr-<n>") — the one actual behavior
// difference between --pr and --issue. Neither arm takes an explicit
// --branch here; each derives its own default name and must resolve
// tracked-remote through the identical algorithm.
test("ensure: --pr (no --branch) derives pr-<n> and tracks an existing origin/pr-<n>, identically to --issue's issue-<n>", async () => {
  const origin = makeOriginRepo();
  try {
    const prSha = publishBranch(origin.originGit, "pr-3005", "pr work");
    const issueSha = publishBranch(origin.originGit, "issue-3006", "issue work");

    const { root: rootPr, git: gitPr } = cloneRepo(origin.tmp, origin.originDir, "root-pr");
    const viaPr = await ensureWorktree({ repoRoot: rootPr, pr: 3005 }); // no --branch: must derive "pr-3005"
    assert.equal(viaPr.ok, true);
    assert.equal(viaPr.branchOrigin, "tracked-remote");
    assert.equal(viaPr.base, "origin/pr-3005");
    assert.equal(gitPr("-C", viaPr.path, "rev-parse", "HEAD").trim(), prSha);
    assert.equal(gitPr("-C", viaPr.path, "rev-parse", "--abbrev-ref", "pr-3005@{upstream}").trim(), "origin/pr-3005");

    const { root: rootIssue, git: gitIssue } = cloneRepo(origin.tmp, origin.originDir, "root-issue");
    const viaIssue = await ensureWorktree({ repoRoot: rootIssue, issue: 3006 }); // no --branch: must derive "issue-3006"
    assert.equal(viaIssue.branchOrigin, viaPr.branchOrigin, "--pr and --issue default-naming resolve through the same algorithm");
    assert.equal(gitIssue("-C", viaIssue.path, "rev-parse", "HEAD").trim(), issueSha);
    assert.equal(gitIssue("-C", viaIssue.path, "rev-parse", "--abbrev-ref", "issue-3006@{upstream}").trim(), "origin/issue-3006");

    // Genuine "--pr ≡ --branch" parity: --issue + an EXPLICIT --branch
    // targeting the SAME branch name --pr derived above must land on the
    // exact same outcome (branchOrigin, base, HEAD sha, upstream) — not just
    // a structurally similar one on a different branch.
    const { root: rootOverride, git: gitOverride } = cloneRepo(origin.tmp, origin.originDir, "root-override");
    const viaOverride = await ensureWorktree({ repoRoot: rootOverride, issue: 9999, branch: "pr-3005" });
    assert.equal(viaOverride.branchOrigin, viaPr.branchOrigin);
    assert.equal(viaOverride.base, viaPr.base);
    assert.equal(gitOverride("-C", viaOverride.path, "rev-parse", "HEAD").trim(), prSha);
    assert.equal(gitOverride("-C", viaOverride.path, "rev-parse", "--abbrev-ref", "pr-3005@{upstream}").trim(), "origin/pr-3005");
  } finally {
    origin.cleanup();
  }
});

// runCli --pr resolves the PR head branch; the library default above stays pr-<n>.
async function runCliJson(argv, lookupPrHead) {
  let out = "";
  const io = { write: (chunk) => { out += chunk; return true; } };
  await runCli(argv, { stdout: io, stderr: io, lookupPrHead });
  process.exitCode = undefined;
  return JSON.parse(out.slice(out.indexOf("{")));
}

test("runCli: --pr without --branch checks out the PR head branch, and a re-run reuses it", async () => {
  const origin = makeOriginRepo();
  try {
    const sha = publishBranch(origin.originGit, "feature-x", "pr work");
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    const lookup = async () => "feature-x";
    const first = await runCliJson(["--repo-root", root, "--pr", "4024"], lookup);
    assert.equal(first.branchOrigin, "tracked-remote");
    assert.equal(git("-C", first.path, "rev-parse", "HEAD").trim(), sha);
    assert.equal(git("-C", first.path, "rev-parse", "--abbrev-ref", "feature-x@{upstream}").trim(), "origin/feature-x");
    const second = await runCliJson(["--repo-root", root, "--pr", "4024"], lookup);
    assert.equal(second.reused, true);
    assert.equal(second.branchOrigin, "reused-local");
  } finally {
    origin.cleanup();
  }
});

test("runCli: an explicit --branch with --pr skips the PR lookup", async () => {
  const origin = makeOriginRepo();
  try {
    publishBranch(origin.originGit, "other", "work");
    const { root } = cloneRepo(origin.tmp, origin.originDir);
    const result = await runCliJson(["--repo-root", root, "--pr", "4024", "--branch", "other"], () => assert.fail("lookup must not run"));
    assert.equal(result.branchOrigin, "tracked-remote");
  } finally {
    origin.cleanup();
  }
});

test("runCli: a PR lookup failure refuses with the recovery and creates no worktree", async () => {
  const origin = makeOriginRepo();
  try {
    const { root } = cloneRepo(origin.tmp, origin.originDir);
    const wt = path.join(root, "tmp", "worktrees", "dev-loops", "pr-4024");
    await assert.rejects(
      runCliJson(["--repo-root", root, "--pr", "4024"], async () => { throw new Error("gh pr view failed: not found"); }),
      /PR 4024.*gh pr view failed: not found.*--branch <head branch>/,
    );
    // The default lookup, against an origin that names no GitHub repository.
    await assert.rejects(runCliJson(["--repo-root", root, "--pr", "4024"], undefined), /PR 4024.*no GitHub repository.*--branch <head branch>/);
    assert.equal(existsSync(wt), false);
  } finally {
    origin.cleanup();
  }
});

test("runCli: a PR head name that branch normalization rewrites refuses; plain and slashed heads pass", async () => {
  const origin = makeOriginRepo();
  try {
    publishBranch(origin.originGit, "fix/x", "slashed work");
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    git("remote", "add", "upstream", origin.originDir);
    const wt = path.join(root, "tmp", "worktrees", "dev-loops", "pr-4024");
    for (const head of ["origin/feature-x", "refs/heads/feature-x", "refs/remotes/origin/feature-x", "upstream/fix-x"]) {
      await assert.rejects(runCliJson(["--repo-root", root, "--pr", "4024"], async () => head), /PR 4024.*cannot be checked out by name/);
      assert.equal(existsSync(wt), false);
    }
    const ok = await runCliJson(["--repo-root", root, "--pr", "4024"], async () => "fix/x");
    assert.equal(ok.branchOrigin, "tracked-remote");
  } finally {
    origin.cleanup();
  }
});

test("runCli: a worktree left on pr-<n> conflicts with the PR head branch", async () => {
  const origin = makeOriginRepo();
  try {
    publishBranch(origin.originGit, "feature-x", "pr work");
    const { root } = cloneRepo(origin.tmp, origin.originDir);
    await ensureWorktree({ repoRoot: root, pr: 4024 });
    await assert.rejects(runCliJson(["--repo-root", root, "--pr", "4024"], async () => "feature-x"), /worktree conflict/);
  } finally {
    origin.cleanup();
  }
});

// WORTH-FIXING-NOW: --branch is a NAME, not a ref. "origin/feature-x" (a
// caller pasting a remote-ref shape by habit) used to build a literal
// "origin/origin/feature-x" local branch, missing the real remote branch
// (origin/feature-x) and forking an ambiguous new one off base instead.
test("ensure: --branch normalizes a remote-ref-shaped value to the bare branch name", async () => {
  const origin = makeOriginRepo();
  try {
    const remoteSha = publishBranch(origin.originGit, "feature-y", "feature work");

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    // Rejected form: "origin/feature-y" must normalize to "feature-y", not
    // build a nested "origin/origin/feature-y" local branch off base.
    const res = await ensureWorktree({ repoRoot: root, issue: 3001, branch: "  origin/feature-y  " });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "tracked-remote");
    assert.equal(res.base, "origin/feature-y");
    assert.equal(git("-C", res.path, "rev-parse", "HEAD").trim(), remoteSha);
    assert.equal(git("-C", res.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature-y");
  } finally {
    origin.cleanup();
  }
});

test("ensure: --branch accepts a plain bare branch name unchanged", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 3002, branch: "plain-name" });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "created-from-base");
    assert.equal(repo.git("-C", res.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "plain-name");
  } finally {
    repo.cleanup();
  }
});

test("ensure: --branch accepts a refs/heads/<b> shaped value, normalized to the bare name", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 4004, branch: "refs/heads/plain-name-2" });
    assert.equal(res.ok, true);
    assert.equal(repo.git("-C", res.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "plain-name-2");
  } finally {
    repo.cleanup();
  }
});

test("ensure: a whitespace-only --branch falls back to the default <kind>-<n> name", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 4005, branch: "   " });
    assert.equal(res.ok, true);
    assert.equal(repo.git("-C", res.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "issue-4005");
  } finally {
    repo.cleanup();
  }
});

// MUST-FIX regression (finding 8): "origin/" normalizes to the empty string
// and used to reach git as `-b ''`, an invalid branch name.
test("ensure: --branch origin/ (collapses to empty after normalizing) falls back to the default name", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 4006, branch: "origin/" });
    assert.equal(res.ok, true);
    assert.equal(repo.git("-C", res.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "issue-4006");
  } finally {
    repo.cleanup();
  }
});

// WFN regression: the ahead/behind test only ever produces merge-base exit 1,
// so `err.status === 1` and a bare catch-all-false mutation are both
// mutation-green. Exercised directly against an unresolvable ref, which
// forces merge-base to exit 128 (a git ERROR), not 1.
test("branchesDiverged: fails safe (not diverged) when merge-base errors, not just on exit 1", () => {
  const repo = makeRepo();
  try {
    assert.equal(branchesDiverged("git", "refs/heads/main", "refs/heads/does-not-exist", repo.root), false);
  } finally {
    repo.cleanup();
  }
});

// NICE-TO-HAVE: a failed best-effort fetch (e.g. no configured remote at
// all) used to degrade silently to created-from-base with no signal in the
// result.
test("ensure: a failed best-effort fetch is signaled via fetchDegraded, not silently swallowed", async () => {
  // makeOriginRepo()'s originDir never gets a `git remote add` — already
  // exactly the "no origin configured" fixture this needs, no hand-rolling.
  const origin = makeOriginRepo();
  try {
    // No "origin" remote configured at all — the fallback candidate itself
    // fails to fetch.
    const res = await ensureWorktree({ repoRoot: origin.originDir, issue: 4007, base: "main" });
    assert.equal(res.ok, true);
    assert.equal(res.fetchDegraded, true);
    assert.equal(res.branchOrigin, "created-from-base");
  } finally {
    origin.cleanup();
  }
});

test("ensure: local branch diverged from origin/<branch> — reported, not silently resolved", async () => {
  const origin = makeOriginRepo();
  try {
    const baseSha = origin.originGit("rev-parse", "HEAD").trim();

    // Fork the remote branch and the local branch from the SAME base commit
    // so neither is an ancestor of the other — a genuine fork, not just
    // "local is ahead", the ordinary harmless state of an in-progress branch.
    const remoteSha = publishBranch(origin.originGit, "issue-2005", "remote-side work");

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    const localSha = publishBranch(git, "issue-2005", "local-side work", baseSha);
    assert.notEqual(localSha, remoteSha);

    const res = await ensureWorktree({ repoRoot: root, issue: 2005 });
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    // Fail-closed on WHICH side wins: local is still re-attached (unchanged
    // existing behavior for an already-existing local branch)...
    assert.equal(res.branchOrigin, "reused-local");
    assert.equal(res.base, "issue-2005");
    // ...but the divergence is surfaced, not silently swallowed.
    assert.deepEqual(res.diverged, { remoteRef: "origin/issue-2005", local: localSha, remote: remoteSha });
  } finally {
    origin.cleanup();
  }
});

// WORTH-FIXING-NOW regression: an ahead/behind local branch (one side is a
// strict ancestor of the other) is the ORDINARY state of an in-progress
// branch — it must never be reported as "diverged", which used to be
// conflated with a genuine fork whenever any error (not just is-ancestor's
// documented "false") escaped the merge-base check.
test("ensure: local branch merely ahead of origin/<branch> is NOT reported as diverged", async () => {
  const origin = makeOriginRepo();
  try {
    origin.originGit("branch", "issue-2007");
    const remoteSha = origin.originGit("rev-parse", "issue-2007").trim();

    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    const localSha = publishBranch(git, "issue-2007", "local-only follow-up work");
    assert.notEqual(localSha, remoteSha, "local must be strictly ahead, not identical");

    const res = await ensureWorktree({ repoRoot: root, issue: 2007 });
    assert.equal(res.ok, true);
    assert.equal(res.branchOrigin, "reused-local");
    assert.equal(res.diverged, undefined, "ahead-of-remote is not a fork");
  } finally {
    origin.cleanup();
  }
});

function branchExistsAt(git, branch) {
  try {
    git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Workspace self-link (#1144): node_modules/@dev-loops/core resolves to the
// fresh worktree's OWN packages/core, not the main checkout's — and the link
// stays untracked (git-ignored).
// ---------------------------------------------------------------------------

test("ensure: node_modules/@dev-loops/core resolves to the worktree's OWN packages/core, untracked", async () => {
  const repo = makeRepo();
  try {
    // A tracked packages/core in main — git worktree add checks out its own
    // on-disk copy, so main's and the worktree's copies are distinct
    // directories even though both are tracked at the same path.
    mkdirSync(path.join(repo.root, "packages/core/src"), { recursive: true });
    writeFileSync(path.join(repo.root, "packages/core/package.json"), '{"name":"@dev-loops/core"}\n');
    writeFileSync(path.join(repo.root, ".gitignore"), "node_modules/\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "add packages/core");
    repo.git("fetch", "-q", "origin");

    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1144, base: "origin/main" });
    assert.equal(res.ok, true);

    const linkPath = path.join(res.path, "node_modules/@dev-loops/core");
    assert.ok(existsSync(linkPath), "self-link exists");
    const { realpathSync, lstatSync } = await import("node:fs");
    assert.ok(lstatSync(linkPath).isSymbolicLink());
    assert.equal(
      realpathSync(linkPath),
      realpathSync(path.join(res.path, "packages/core")),
      "resolves to the worktree's OWN packages/core",
    );
    assert.notEqual(
      realpathSync(linkPath),
      realpathSync(path.join(repo.root, "packages/core")),
      "must NOT resolve to the main checkout's packages/core",
    );

    // Untracked: node_modules is gitignored repo-wide (asserted, not changed).
    const ignored = repo.git("-C", res.path, "check-ignore", "-q", "node_modules/@dev-loops/core");
    // execFileSync throws on non-zero exit; reaching here means exit 0 (ignored).
    assert.equal(ignored, "");
    const statusInWorktree = execFileSync("git", ["status", "--porcelain"], {
      cwd: res.path,
      encoding: "utf8",
    });
    assert.ok(
      !statusInWorktree.includes("node_modules"),
      `node_modules must not show up in git status, got: ${statusInWorktree}`,
    );
  } finally {
    repo.cleanup();
  }
});

test("ensure: workspace self-link survives re-provisioning an existing worktree (idempotent)", async () => {
  const repo = makeRepo();
  try {
    mkdirSync(path.join(repo.root, "packages/core"), { recursive: true });
    writeFileSync(path.join(repo.root, "packages/core/package.json"), '{"name":"@dev-loops/core"}\n');
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "add packages/core");
    repo.git("fetch", "-q", "origin");

    const first = await ensureWorktree({ repoRoot: repo.root, issue: 42, base: "origin/main" });
    const linkPath = path.join(first.path, "node_modules/@dev-loops/core");
    assert.ok(existsSync(linkPath));

    // Re-provision (reuse path) must not fail and must keep the link valid.
    const second = await ensureWorktree({ repoRoot: repo.root, issue: 42, base: "origin/main" });
    assert.equal(second.reused, true);
    const { realpathSync } = await import("node:fs");
    assert.equal(realpathSync(linkPath), realpathSync(path.join(second.path, "packages/core")));
  } finally {
    repo.cleanup();
  }
});

test("ensure: a real node process resolves @dev-loops/core to the worktree's OWN packages/core (#1432)", async () => {
  const repo = makeRepo();
  try {
    // "main" with the `exports` field omitted entirely, so a bare
    // `import.meta.resolve("@dev-loops/core")` resolves via Node's legacy
    // main fallback. (The real @dev-loops/core ships an `exports` map; this
    // fixture only needs SOME resolvable entry to prove which copy wins.)
    mkdirSync(path.join(repo.root, "packages/core"), { recursive: true });
    writeFileSync(
      path.join(repo.root, "packages/core/package.json"),
      '{"name":"@dev-loops/core","type":"module","main":"./index.mjs"}\n',
    );
    writeFileSync(path.join(repo.root, "packages/core/index.mjs"), "export const marker = \"root\";\n");
    writeFileSync(path.join(repo.root, ".gitignore"), "node_modules/\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "add resolvable packages/core");
    repo.git("fetch", "-q", "origin");

    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1432, base: "origin/main" });
    assert.equal(res.ok, true);

    // Diverge the worktree's OWN copy from the checkout's, simulating an
    // in-progress edit — proves resolution follows the worktree, not a copy
    // that merely happens to start out identical.
    writeFileSync(path.join(res.path, "packages/core/index.mjs"), "export const marker = \"worktree\";\n");

    const script = [
      "const resolved = import.meta.resolve('@dev-loops/core');",
      "const mod = await import(resolved);",
      "console.log(JSON.stringify({ resolved, marker: mod.marker }));",
    ].join("\n");
    const out = execFileSync((Bun.which("node") ?? "node"), ["--input-type=module", "-e", script], {
      cwd: res.path,
      encoding: "utf8",
    });
    const { resolved, marker } = JSON.parse(out);
    const { fileURLToPath } = await import("node:url");
    const resolvedPath = fileURLToPath(resolved);
    const { realpathSync } = await import("node:fs");
    assert.equal(realpathSync(path.dirname(resolvedPath)), realpathSync(path.join(res.path, "packages/core")));
    assert.equal(marker, "worktree", "resolved module content is the worktree's OWN edit, not the checkout's");
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Provisioning is invoked (injected core) and fails soft
// ---------------------------------------------------------------------------

test("ensure: invokes the provision core and never aborts on a provision warning", async () => {
  const repo = makeRepo();
  try {
    let called = false;
    const provision = ({ worktreePath, repoRoot }) => {
      called = true;
      assert.equal(repoRoot, repo.root);
      assert.equal(worktreePath, path.join(repo.root, "tmp/worktrees/dev-loops/issue-3"));
      return { ok: true, actions: [], summary: { warnings: 1 } }; // a warning — must not abort
    };
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 3 }, { provision });
    assert.equal(called, true);
    assert.equal(res.ok, true);
    assert.equal(res.created, true);
    assert.equal(res.provision.summary.warnings, 1);
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Default-branch guard wiring. These drive the real ensureWorktree end to end:
// the guard module's own suite proves the hooks behave, but only these prove
// ensure-worktree installs them into the right directory with the right branch.
// ---------------------------------------------------------------------------

test("ensure: installs the guard into the PRIMARY checkout, baking in the real default branch", async () => {
  const repo = makeRepo();
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1452 });
    assert.equal(res.ok, true);
    assert.equal(res.guard.ok, true);
    assert.deepEqual(res.guard.defaultBranches, ["main"]);

    // The PRIMARY checkout's hook dir is the target — a worktree-local install
    // would leave this path missing while still reporting success.
    const hook = path.join(repo.root, ".git", "hooks", "pre-commit");
    assert.ok(existsSync(hook), "guard installed in the primary checkout's hook dir");
    const body = readFileSync(hook, "utf8");
    assert.match(body, /dev-loops:default-branch-guard/);
    assert.match(body, /^defaults="main"$/m);
    assert.ok(statSync(hook).mode & 0o111, "hook is executable");

    // And it actually fires: a commit on the default branch is refused.
    assert.throws(
      () => repo.git("commit", "-q", "--allow-empty", "-m", "on main"),
      (err) => /refusing to commit on the default branch/.test(String(err.stderr)),
    );
  } finally {
    repo.cleanup();
  }
});

test("ensure: a repo whose default ref is not `main` gets `master` baked in, unconditionally, and enforces it", async () => {
  const repo = makeRepo({ branch: "master" });
  try {
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1452 });
    assert.equal(res.ok, true);
    // No refs/remotes/origin/main here, so the main-or-master guess must be
    // rejected rather than protecting a branch this repo does not have —
    // asserted unconditionally, not "if it resolved": a hedge here would stay
    // green even if resolution silently degraded to inert on every non-main repo.
    assert.deepEqual(res.guard.defaultBranches, ["master"]);
    const body = readFileSync(path.join(repo.root, ".git", "hooks", "pre-commit"), "utf8");
    assert.doesNotMatch(body, /^defaults="main"$/m);
    assert.match(body, /^defaults="master"$/m);
    assert.throws(
      () => repo.git("commit", "-q", "--allow-empty", "-m", "on master"),
      (err) => /refusing to commit on the default branch/.test(String(err.stderr)),
    );
  } finally {
    repo.cleanup();
  }
});

// The guard is a REPO-WIDE shared resource (one hook directory), not
// per-invocation state — so it protects the repo's real default only. --base
// selects the start point of a new worktree and never adds a guarded branch,
// and no --base value may strip protection from the real default.
test("ensure: --base is the start point of the new worktree and never guards that branch", async () => {
  const repo = makeRepo();
  try {
    repo.git("checkout", "-q", "-b", "release/1.0");
    repo.git("commit", "-q", "--allow-empty", "-m", "release only");
    repo.git("checkout", "-q", "main");
    repo.git("fetch", "-q", "origin");
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 42, base: "origin/release/1.0" });
    assert.equal(res.ok, true);
    assert.equal(res.base, "origin/release/1.0");
    assert.equal(repo.git("-C", res.path, "rev-parse", "HEAD"), repo.git("rev-parse", "origin/release/1.0"));
    assert.deepEqual(res.guard.defaultBranches, ["main"]);

    assert.throws(
      () => repo.git("commit", "-q", "--allow-empty", "-m", "test(guard): on main"),
      (err) => /refusing to commit on the default branch/.test(String(err.stderr)),
      "the real default must still be refused",
    );
    repo.git("checkout", "-q", "release/1.0");
    repo.git("commit", "-q", "--allow-empty", "-m", "test(guard): own work");
    repo.git("checkout", "-q", "-b", "push-source");
    repo.git("commit", "-q", "--allow-empty", "-m", "test(guard): own work to push");
    repo.git("push", "-q", "origin", "HEAD:refs/heads/release/1.0");
    assert.equal(repo.git("rev-parse", "release/1.0"), repo.git("rev-parse", "push-source"));
  } finally {
    repo.cleanup();
  }
});

test("ensure: the reuse-local and detached-reuse paths with --base guard only the repo default", async () => {
  const repo = makeRepo();
  try {
    repo.git("branch", "release/1.0");
    repo.git("fetch", "-q", "origin");
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 42 });

    const reused = await ensureWorktree({ repoRoot: repo.root, issue: 42, base: "origin/release/1.0" });
    assert.equal(reused.branchOrigin, "reused-local");
    assert.deepEqual(reused.guard.defaultBranches, ["main"]);

    repo.git("-C", first.path, "checkout", "-q", "--detach");
    const detached = await ensureWorktree({ repoRoot: repo.root, issue: 42, base: "origin/release/1.0" });
    assert.equal(detached.branchOrigin, "reused-detached");
    assert.deepEqual(detached.guard.defaultBranches, ["main"]);
  } finally {
    repo.cleanup();
  }
});

test("ensure: with origin/HEAD unset, --base keeps a recorded default guarded and a fresh repo guards nothing", async () => {
  const recorded = makeRepo();
  const fresh = makeRepo();
  const unsetHead = (repo) => {
    repo.git("config", "remote.origin.followRemoteHEAD", "never"); // newer git recreates origin/HEAD on fetch
    repo.git("remote", "set-head", "origin", "--delete");
    repo.git("branch", "release/1.0");
    repo.git("fetch", "-q", "origin");
  };
  try {
    await ensureWorktree({ repoRoot: recorded.root, issue: 1 });
    unsetHead(recorded);
    const kept = await ensureWorktree({ repoRoot: recorded.root, issue: 2, base: "origin/release/1.0" });
    assert.deepEqual(kept.guard.defaultBranches, ["main"]);

    unsetHead(fresh);
    const inert = await ensureWorktree({ repoRoot: fresh.root, issue: 2, base: "origin/release/1.0" });
    assert.deepEqual(inert.guard.defaultBranches, []);
    assert.match(inert.guard.reason, /default branch could not be resolved/);
  } finally {
    recorded.cleanup();
    fresh.cleanup();
  }
});

test("ensure: a later call with a DIFFERENT explicit --base never un-guards the real default", async () => {
  const repo = makeRepo();
  try {
    repo.git("branch", "spike/a");
    repo.git("branch", "spike/b");
    repo.git("fetch", "-q", "origin");
    await ensureWorktree({ repoRoot: repo.root, issue: 1, base: "origin/spike/a" });
    const second = await ensureWorktree({ repoRoot: repo.root, issue: 2, base: "origin/spike/b" });
    assert.ok(second.guard.defaultBranches.includes("main"), "the real default survives across differing --base calls");
    assert.throws(
      () => repo.git("commit", "-q", "--allow-empty", "-m", "on main"),
      (err) => /refusing to commit on the default branch/.test(String(err.stderr)),
    );
  } finally {
    repo.cleanup();
  }
});

// Regression for the bug this fixes: guardedBranches() used to resolve the
// repo's OWN default from the --base's remote, so a --base whose first
// segment was NOT a real remote name (a bare slashed branch, exactly the
// shape `workflow.baseBranch` documents — "main" or "spike/foo") misparsed
// as remote="release", found no such remote, and rewrote the shared hooks to
// defaults="" — silently un-guarding the real default while guard.ok stayed
// true.
test("ensure: a bare slashed --base (no matching remote) never un-guards the real default", async () => {
  const repo = makeRepo();
  try {
    await ensureWorktree({ repoRoot: repo.root, issue: 1 });
    repo.git("branch", "release/1.0");
    repo.git("fetch", "-q", "origin");
    const second = await ensureWorktree({ repoRoot: repo.root, issue: 2, base: "release/1.0" });
    assert.equal(second.guard.ok, true);
    assert.ok(second.guard.defaultBranches.includes("main"), "the real default survives a bare slashed --base");
    assert.throws(
      () => repo.git("commit", "-q", "--allow-empty", "-m", "on main"),
      (err) => /refusing to commit on the default branch/.test(String(err.stderr)),
    );
  } finally {
    repo.cleanup();
  }
});

// Same defect, different trigger: a --base on a SECOND real remote (a fork's
// "upstream") must not make the repo's OWN default track THAT remote's HEAD
// either — the repo default is always origin's, independent of --base.
test("ensure: a --base on a different real remote never un-guards the real default", async () => {
  const repo = makeRepo();
  try {
    await ensureWorktree({ repoRoot: repo.root, issue: 1 });
    // A second, genuinely-configured remote whose HEAD is not "main" — the
    // pre-fix code used THIS remote to resolve the repo's own default too.
    repo.git("branch", "develop");
    repo.git("remote", "add", "upstream", repo.root);
    repo.git("fetch", "-q", "upstream");
    const second = await ensureWorktree({ repoRoot: repo.root, issue: 2, base: "upstream/develop" });
    assert.equal(second.guard.ok, true);
    assert.ok(second.guard.defaultBranches.includes("main"), "the real default (origin's) survives a --base on a different remote");
    assert.throws(
      () => repo.git("commit", "-q", "--allow-empty", "-m", "on main"),
      (err) => /refusing to commit on the default branch/.test(String(err.stderr)),
    );
  } finally {
    repo.cleanup();
  }
});

// An empty-but-SET core.hooksPath ("" — git runs NO hooks at all in that
// case) used to collapse to the same `null` as unset, so the guard installed
// hooks git would never execute and reported guard.ok: true anyway.
test("ensure: refuses to install when core.hooksPath is set to an empty string", async () => {
  const repo = makeRepo();
  try {
    repo.git("config", "core.hooksPath", "");
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1452 });
    assert.equal(res.ok, true, "worktree still created — the guard is best-effort");
    assert.equal(res.guard.ok, false);
    assert.match(res.guard.reason, /core\.hooksPath/);
    assert.ok(
      !existsSync(path.join(repo.root, ".git", "hooks", "pre-commit")),
      "no hook written where git would never read it",
    );
  } finally {
    repo.cleanup();
  }
});

// Stacking a worktree on a live branch must leave the shared hooks as a
// base-free call writes them, so the worktree that owns that branch can still
// commit and push.
test("ensure: stacking --base on a live worktree branch leaves the shared hooks unchanged", async () => {
  const repo = makeRepo();
  const hookBodies = () =>
    ["pre-commit", "pre-merge-commit", "pre-push"].map((hook) => readFileSync(path.join(repo.root, ".git", "hooks", hook), "utf8"));
  try {
    const owner = await ensureWorktree({ repoRoot: repo.root, issue: 100 });
    assert.equal(owner.ok, true);
    repo.git("fetch", "-q", "origin"); // publish the freshly-created issue-100 branch as origin/issue-100
    const baseFree = hookBodies();

    const stacked = await ensureWorktree({ repoRoot: repo.root, issue: 101, base: "origin/issue-100" });
    assert.equal(stacked.ok, true);
    assert.deepEqual(hookBodies(), baseFree);
    for (const body of hookBodies()) assert.match(body, /^explicit_defaults=""$/m);

    repo.git("-C", owner.path, "commit", "-q", "--allow-empty", "-m", "test(guard): own work");
  } finally {
    repo.cleanup();
  }
});

// Coverage gap the reviewer flagged at the module level: seeding the reported
// `defaultBranches` before the write loop claimed enforcement even when every
// guarded slot was occupied by a foreign hook and nothing was written.
test("ensure: with every guarded hook slot foreign, guard reports nothing enforced (not a false ok:true main)", async () => {
  const repo = makeRepo();
  try {
    mkdirSync(path.join(repo.root, ".git", "hooks"), { recursive: true });
    for (const hook of ["pre-commit", "pre-merge-commit", "pre-push"]) {
      writeFileSync(path.join(repo.root, ".git", "hooks", hook), "#!/bin/sh\n# someone else's hook\nexit 0\n", { mode: 0o755 });
    }
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1452 });
    assert.equal(res.ok, true);
    assert.equal(res.guard.ok, true);
    assert.deepEqual(res.guard.installed, []);
    assert.deepEqual(res.guard.defaultBranches, [], "nothing was written, so nothing may read as enforced");
    // And the commit actually passes — the report matches reality. --no-verify:
    // this exercises the foreign-pre-commit-slot report, not the commit-msg
    // guard (issue #1869), whose OWN slot is free and installs regardless.
    repo.git("commit", "-q", "--no-verify", "--allow-empty", "-m", "on main, unguarded by foreign hooks");
  } finally {
    repo.cleanup();
  }
});

test("ensure: refuses to install when core.hooksPath points git elsewhere", async () => {
  const repo = makeRepo();
  try {
    repo.git("config", "core.hooksPath", ".husky");
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1452 });
    assert.equal(res.ok, true, "worktree still created — the guard is best-effort");
    assert.equal(res.guard.ok, false);
    assert.match(res.guard.reason, /core\.hooksPath/);
    assert.ok(
      !existsSync(path.join(repo.root, ".git", "hooks", "pre-commit")),
      "no hook written where git would never read it",
    );
  } finally {
    repo.cleanup();
  }
});

// PR 1506 survivor: the JSON.stringify escaping of core.hooksPath inside the
// two refusal reasons has no regression pin. Reverting to a plain template
// interpolation (dropping the `\"` and `\\` escapes) leaves the suite green.
// This pins the ESCAPED form, so an unescaped raw value is the failure mode.
test("ensure: refusal reason JSON-escapes a special-character core.hooksPath value", async () => {
  const repo = makeRepo();
  try {
    // A value that JSON.stringify must escape in BOTH directions: a double
    // quote (needs `\"`) and a backslash (needs `\\`).
    const evilPath = `weird"path\\here`;
    repo.git("config", "core.hooksPath", evilPath);
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 1452 });
    assert.equal(res.ok, true, "worktree still created — the guard is best-effort");
    assert.equal(res.guard.ok, false);
    assert.match(res.guard.reason, /core\.hooksPath/);
    // The reason must carry the JSON.stringify-escaped form (`weird\"path\\here`),
    // proving the value is stringified rather than interpolated raw.
    assert.match(
      res.guard.reason,
      /weird\\"path\\\\here/u,
      "core.hooksPath value must appear JSON-escaped (quote-derived `\\\"` and backslash `\\\\`), not raw",
    );
    // The refusal is recorded on BOTH surfaces: the top-level `reason` above AND
    // the per-hook `skipped[].reason` built from `skipReason`. The survivor notes
    // pin both, so assert the escaped value on the per-hook reasons too — a revert
    // that only re-breaks the per-hook string must still fail the suite.
    assert.ok(
      Array.isArray(res.guard.skipped) && res.guard.skipped.length > 0,
      "refusal reports a per-hook skipped entry",
    );
    for (const entry of res.guard.skipped) {
      assert.match(
        entry.reason,
        /weird\\"path\\\\here/u,
        "per-hook skipped reason must also carry the JSON-escaped core.hooksPath value",
      );
    }
    assert.ok(
      !existsSync(path.join(repo.root, ".git", "hooks", "pre-commit")),
      "no hook written where git would never read it",
    );
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Create-path dependency install (#2535, WORKTREE-DEPS-ISOLATED)
// ---------------------------------------------------------------------------

// Root workspace depends on `pkg` (dependencies), `dev` (devDependencies) and `opt` (optionalDependencies).
const BUN_LOCK = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "dependencies": { "pkg": "1.0.0", }, "devDependencies": { "dev": "1.0.0", }, "optionalDependencies": { "opt": "1.0.0", }, },
  },
}
`;

function commitBunLock(repo, lock = BUN_LOCK) {
  writeFileSync(path.join(repo.root, "bun.lock"), lock);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "lock");
  repo.git("fetch", "-q", "origin");
}

test("ensure: create runs the dep install inside the new worktree before provision and reports deps", async () => {
  const repo = makeRepo();
  try {
    commitBunLock(repo);
    const order = [];
    const res = await ensureWorktree(
      { repoRoot: repo.root, issue: 21 },
      {
        installDeps: (cwd) => { order.push(["install", cwd]); return { ok: true }; },
        provision: () => { order.push(["provision"]); return { ok: true, summary: {} }; },
      },
    );
    assert.deepEqual(order.map((o) => o[0]), ["install", "provision"]);
    assert.equal(order[0][1], res.path);
    assert.deepEqual(res.deps, { ran: true, ok: true });
  } finally {
    repo.cleanup();
  }
});

test("ensure: a failing or throwing dep install never fails the worktree", async () => {
  const repo = makeRepo();
  try {
    commitBunLock(repo);
    const failed = await ensureWorktree({ repoRoot: repo.root, issue: 22 }, { installDeps: () => ({ ok: false, exitCode: 1, reason: "drift" }) });
    assert.equal(failed.ok, true);
    assert.deepEqual(failed.deps, { ran: true, ok: false, exitCode: 1, reason: "drift" });
    const thrown = await ensureWorktree({ repoRoot: repo.root, issue: 23 }, { installDeps: () => { throw new Error("no bun"); } });
    assert.equal(thrown.ok, true);
    assert.equal(thrown.deps.ok, false);
    assert.equal(thrown.deps.reason, "no bun");
  } finally {
    repo.cleanup();
  }
});

test("ensure: no bun.lock skips the install", async () => {
  const repo = makeRepo();
  try {
    const created = await ensureWorktree({ repoRoot: repo.root, issue: 24 }, { installDeps: () => assert.fail("must not install") });
    assert.deepEqual(created.deps, { ok: true, ran: false, reason: "no bun.lock" });
  } finally {
    repo.cleanup();
  }
});

// ---------------------------------------------------------------------------
// A reused local branch is brought up to date with its base (baseSync)
// ---------------------------------------------------------------------------

// Advance `main` in a repo whose default-branch guard hooks are installed.
function advanceMain(git, message = "advance") {
  git("-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", message);
  return git("rev-parse", "main").trim();
}

async function ensureWithWarns(args, deps) {
  const lines = [];
  const realWrite = process.stderr.write;
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    const res = await ensureWorktree(args, deps);
    return { res, warns: lines.filter((l) => l.startsWith("[ensure-worktree] WARN") && l.includes("baseSync")) };
  } finally {
    process.stderr.write = realWrite;
  }
}

test("ensure: re-attaching a left-behind local branch fast-forwards it to the base", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3901 });
    repo.git("worktree", "remove", "--force", first.path);
    writeFileSync(path.join(repo.root, "bun.lock"), BUN_LOCK);
    repo.git("add", "-A");
    const mainSha = advanceMain(repo.git, "lock");
    const seen = [];
    const res = await ensureWorktree(
      { repoRoot: repo.root, issue: 3901 },
      { installDeps: (cwd) => { seen.push(existsSync(path.join(cwd, "bun.lock"))); return { ok: true }; } },
    );
    assert.equal(res.created, true);
    assert.equal(res.branchOrigin, "reused-local");
    assert.deepEqual(res.baseSync, { base: "origin/main", behind: 1, ahead: 0, fastForwarded: true });
    assert.equal(repo.git("-C", res.path, "rev-parse", "HEAD").trim(), mainSha);
    assert.deepEqual(seen, [true], "the install saw the fast-forwarded lockfile");
  } finally {
    repo.cleanup();
  }
});

test("ensure: --base HEAD resolves in the main checkout, so a behind branch really fast-forwards", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3902 });
    repo.git("worktree", "remove", "--force", first.path);
    const mainSha = advanceMain(repo.git, "next");
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 3902, base: "HEAD" }, { installDeps: () => ({ ok: true }) });
    assert.equal(res.baseSync.fastForwarded, true);
    assert.equal(repo.git("-C", res.path, "rev-parse", "HEAD").trim(), mainSha);
  } finally {
    repo.cleanup();
  }
});

// A left-behind local branch (no own commits) forked from its remote branch, which main has since
// merged through a merge commit: the fast-forward resolves the fork, so no `diverged` is reported.
function makeMergedRemoteFork(issue) {
  const origin = makeOriginRepo();
  const branch = `issue-${issue}`;
  publishBranch(origin.originGit, branch, "remote-side work");
  origin.originGit("commit", "-q", "--allow-empty", "-m", "main moves on");
  const { root, git } = cloneRepo(origin.tmp, origin.originDir);
  git("branch", branch, "main");
  const mergeIntoMain = () => origin.originGit("merge", "-q", "--no-ff", "-m", "merge", branch);
  return { origin, root, git, mergeIntoMain };
}

test("ensure: re-attaching a branch whose fork was merged into the base reports no divergence", async () => {
  const fork = makeMergedRemoteFork(3904);
  try {
    fork.mergeIntoMain();
    const res = await ensureWorktree({ repoRoot: fork.root, issue: 3904 });
    assert.equal(res.branchOrigin, "reused-local");
    assert.equal(res.baseSync.fastForwarded, true);
    assert.equal(res.diverged, undefined);
  } finally {
    fork.origin.cleanup();
  }
});

test("ensure: reusing a worktree whose fork was merged into the base reports no divergence", async () => {
  const fork = makeMergedRemoteFork(3905);
  try {
    const first = await ensureWorktree({ repoRoot: fork.root, issue: 3905 });
    assert.ok(first.diverged, "before the merge the fork is real");
    fork.mergeIntoMain();
    const res = await ensureWorktree({ repoRoot: fork.root, issue: 3905 });
    assert.equal(res.reused, true);
    assert.equal(res.baseSync.fastForwarded, true);
    assert.equal(res.diverged, undefined);
  } finally {
    fork.origin.cleanup();
  }
});

test("ensure: reusing a worktree fast-forwards a behind branch before the dependency refresh", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3902 });
    writeFileSync(path.join(repo.root, "bun.lock"), BUN_LOCK);
    repo.git("add", "-A");
    const mainSha = advanceMain(repo.git, "lock");
    const seen = [];
    const res = await ensureWorktree(
      { repoRoot: repo.root, issue: 3902 },
      { installDeps: (cwd) => { seen.push(existsSync(path.join(cwd, "bun.lock"))); return { ok: true }; } },
    );
    assert.equal(res.reused, true);
    assert.equal(res.branchOrigin, "reused-local");
    assert.deepEqual(res.baseSync, { base: "origin/main", behind: 1, ahead: 0, fastForwarded: true });
    assert.equal(repo.git("-C", first.path, "rev-parse", "HEAD").trim(), mainSha);
    assert.deepEqual(seen, [true], "the install saw the fast-forwarded lockfile");
    assert.equal(res.deps.ran, true);
  } finally {
    repo.cleanup();
  }
});

test("ensure: a behind branch with its own commits is reported, never rewritten", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3903 });
    repo.git("-C", first.path, "commit", "-q", "--no-verify", "--allow-empty", "-m", "own work");
    const ownSha = repo.git("-C", first.path, "rev-parse", "HEAD").trim();
    advanceMain(repo.git);
    const { res, warns } = await ensureWithWarns({ repoRoot: repo.root, issue: 3903 });
    assert.deepEqual(res.baseSync, { base: "origin/main", behind: 1, ahead: 1, fastForwarded: false });
    assert.equal(repo.git("-C", first.path, "rev-parse", "HEAD").trim(), ownSha);
    assert.equal(warns.length, 0);
  } finally {
    repo.cleanup();
  }
});

test("ensure: a behind branch is not fast-forwarded when ANY candidate remote's same-named branch has commits the base lacks", async () => {
  const origin = makeOriginRepo();
  try {
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    const upstream = cloneRepo(origin.tmp, origin.originDir, "upstream");
    git("remote", "add", "upstream", upstream.root);
    const first = await ensureWorktree({ repoRoot: root, issue: 3907 });
    git("worktree", "remove", "--force", first.path);
    const localSha = git("rev-parse", "issue-3907").trim();
    publishBranch(origin.originGit, "issue-3907", "origin-only work", "HEAD");
    upstream.git("branch", "issue-3907");
    upstream.git("commit", "-q", "--allow-empty", "-m", "advance");
    const { res, warns } = await ensureWithWarns({ repoRoot: root, issue: 3907, base: "upstream/main" });
    assert.equal(res.branchOrigin, "reused-local");
    assert.deepEqual(res.baseSync, { base: "upstream/main", behind: 1, ahead: 0, fastForwarded: false });
    assert.equal(git("rev-parse", "issue-3907").trim(), localSha);
    assert.equal(warns.length, 0);
  } finally {
    origin.cleanup();
  }
});

test("ensure: a behind branch is not fast-forwarded when its remote branch has commits the base lacks", async () => {
  const origin = makeOriginRepo();
  try {
    const { root, git } = cloneRepo(origin.tmp, origin.originDir);
    const first = await ensureWorktree({ repoRoot: root, issue: 3904 });
    git("worktree", "remove", "--force", first.path);
    const localSha = git("rev-parse", "issue-3904").trim();
    publishBranch(origin.originGit, "issue-3904", "remote work", "HEAD");
    origin.originGit("commit", "-q", "--allow-empty", "-m", "advance");
    const res = await ensureWorktree({ repoRoot: root, issue: 3904 });
    assert.equal(res.branchOrigin, "reused-local");
    assert.deepEqual(res.baseSync, { base: "origin/main", behind: 1, ahead: 0, fastForwarded: false });
    assert.equal(git("rev-parse", "issue-3904").trim(), localSha);
  } finally {
    origin.cleanup();
  }
});

test("ensure: a fast-forward git refuses stays fail-soft with one WARN", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3905 });
    const before = repo.git("-C", first.path, "rev-parse", "HEAD").trim();
    writeFileSync(path.join(repo.root, "clash.txt"), "incoming");
    repo.git("add", "-A");
    advanceMain(repo.git, "add clash");
    writeFileSync(path.join(first.path, "clash.txt"), "local edit");
    const { res, warns } = await ensureWithWarns({ repoRoot: repo.root, issue: 3905 });
    assert.equal(res.ok, true);
    assert.deepEqual(res.baseSync, { base: "origin/main", behind: 1, ahead: 0, fastForwarded: false });
    assert.equal(repo.git("-C", first.path, "rev-parse", "HEAD").trim(), before);
    assert.equal(warns.length, 1);
  } finally {
    repo.cleanup();
  }
});

test("ensure: merge.autoStash=true does not let the fast-forward rewrite a conflicting tracked edit", async () => {
  const repo = makeRepo();
  try {
    writeFileSync(path.join(repo.root, "clash.txt"), "base");
    repo.git("add", "-A");
    advanceMain(repo.git, "add clash");
    repo.git("config", "merge.autoStash", "true");
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3908 });
    const before = repo.git("-C", first.path, "rev-parse", "HEAD").trim();
    writeFileSync(path.join(repo.root, "clash.txt"), "incoming");
    repo.git("add", "-A");
    advanceMain(repo.git, "change clash");
    writeFileSync(path.join(first.path, "clash.txt"), "local edit");
    const { res, warns } = await ensureWithWarns({ repoRoot: repo.root, issue: 3908 });
    assert.equal(res.ok, true);
    assert.deepEqual(res.baseSync, { base: "origin/main", behind: 1, ahead: 0, fastForwarded: false });
    assert.equal(repo.git("-C", first.path, "rev-parse", "HEAD").trim(), before);
    assert.equal(readFileSync(path.join(first.path, "clash.txt"), "utf8"), "local edit");
    assert.equal(repo.git("stash", "list").trim(), "");
    assert.equal(warns.length, 1);
  } finally {
    repo.cleanup();
  }
});

test("ensure: an unresolvable base skips the sync with one WARN and no baseSync", async () => {
  const repo = makeRepo();
  try {
    const first = await ensureWorktree({ repoRoot: repo.root, issue: 3906 });
    const before = repo.git("-C", first.path, "rev-parse", "HEAD").trim();
    const { res, warns } = await ensureWithWarns({ repoRoot: repo.root, issue: 3906, base: "origin/no-such-branch" });
    assert.equal(res.ok, true);
    assert.equal(res.baseSync, undefined);
    assert.equal(repo.git("-C", first.path, "rev-parse", "HEAD").trim(), before);
    assert.equal(warns.length, 1);
  } finally {
    repo.cleanup();
  }
});

test("ensure: reuse with unchanged deps does not install and reports no deps", async () => {
  const repo = makeRepo();
  try {
    commitBunLock(repo);
    await ensureWorktree({ repoRoot: repo.root, issue: 25 }, { installDeps: () => ({ ok: true }) });
    const reused = await ensureWorktree({ repoRoot: repo.root, issue: 25 }, { installDeps: () => assert.fail("must not install on reuse") });
    assert.equal(reused.reused, true);
    assert.equal(reused.deps, undefined);
  } finally {
    repo.cleanup();
  }
});

test("ensure: a filesystem error in the deps stamp never throws and reports stampWritten false", async () => {
  const repo = makeRepo();
  try {
    commitBunLock(repo);
    const created = await ensureWorktree({ repoRoot: repo.root, issue: 26 }, { installDeps: () => ({ ok: true }) });
    // A directory at the stamp path makes the stamp read fail with EISDIR and the rewrite fail too.
    const stamp = path.join(created.path, "node_modules", ".dev-loops-deps-stamp");
    rmSync(stamp, { force: true });
    mkdirSync(stamp, { recursive: true });
    const reused = await ensureWorktree({ repoRoot: repo.root, issue: 26 }, { installDeps: () => ({ ok: true }) });
    assert.equal(reused.reused, true);
    assert.equal(reused.deps.ran, true);
    assert.equal(reused.deps.stampWritten, false);
  } finally {
    repo.cleanup();
  }
});

// #2865: provisioning renders the Pi-valid agent set into the (untracked) .pi/agents.
test("ensure: provisioning renders .pi/agents as a real Pi-valid dir and keeps the tree clean (create + reuse)", async () => {
  const repo = makeRepo();
  try {
    writeFileSync(path.join(repo.root, ".gitignore"), ".pi/agents/\n");
    writeFileSync(path.join(repo.root, "package.json"), JSON.stringify({ name: "dev-loops" }));
    mkdirSync(path.join(repo.root, "agents"));
    writeFileSync(path.join(repo.root, "agents", "quality.agent.md"), "---\nname: quality\ndescription: q\ntools: read, search, execute, bash\n---\nbody\n");
    repo.git("add", ".gitignore", "package.json", "agents");
    repo.git("commit", "-q", "-m", "ignore agents");
    repo.git("fetch", "-q", "origin");
    for (const pass of ["create", "reuse"]) {
      const res = await ensureWorktree({ repoRoot: repo.root, issue: 2865, base: "origin/main" });
      assert.equal(res.ok, true, pass);
      const dir = path.join(res.path, ".pi", "agents");
      assert.equal(lstatSync(dir).isDirectory(), true, `${pass}: real directory`);
      const tools = readFileSync(path.join(dir, "quality.agent.md"), "utf8").match(/^tools: (.+)$/m)[1].split(",").map((t) => t.trim());
      for (const t of ["grep", "find", "ls", "bash"]) assert.ok(tools.includes(t), `${pass}: ${t}`);
      for (const t of ["search", "execute"]) assert.ok(!tools.includes(t), `${pass}: no ${t}`);
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: res.path, encoding: "utf8", env: REPO_GIT_ENV }), "");
      assert.equal(res.warning, undefined, `${pass}: no dirty warning on a clean tree`);
    }
  } finally {
    repo.cleanup();
  }
});

// #2854 slice 3: a worktree dirtied by provisioning is reported, never silent.
test("ensure: a dirty tree after provisioning yields a typed dirty_after_provision warning (create + reuse)", async () => {
  const repo = makeRepo();
  try {
    const provision = ({ worktreePath }) => {
      writeFileSync(path.join(worktreePath, "provision-leftover.txt"), "x\n");
      return { ok: true, actions: [], summary: {} };
    };
    for (const pass of ["create", "reuse"]) {
      const res = await ensureWorktree({ repoRoot: repo.root, issue: 2854 }, { provision });
      assert.equal(res.created, pass === "create", pass);
      assert.deepEqual(res.warning, { code: "dirty_after_provision", paths: ["provision-leftover.txt"] }, pass);
    }
  } finally {
    repo.cleanup();
  }
});

// #2854 slice 3: paths are NUL-delimited and untracked files are always listed, whatever quoting/status config applies.
test("ensure: dirty_after_provision paths survive spaces, renames and status.showUntrackedFiles=no", async () => {
  const repo = makeRepo();
  try {
    const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: REPO_GIT_ENV });
    const provision = ({ worktreePath }) => {
      run(worktreePath, "config", "status.showUntrackedFiles", "no");
      writeFileSync(path.join(worktreePath, "my file.txt"), "x\n");
      return { ok: true, actions: [], summary: {} };
    };
    const created = await ensureWorktree({ repoRoot: repo.root, issue: 2854 }, { provision });
    assert.deepEqual(created.warning, { code: "dirty_after_provision", paths: ["my file.txt"] });
    run(created.path, "add", "my file.txt");
    run(created.path, "commit", "-q", "-m", "test(loop): add file");
    run(created.path, "mv", "my file.txt", "new name.txt");
    const reused = await ensureWorktree({ repoRoot: repo.root, issue: 2854 }, { provision: () => ({ ok: true, actions: [], summary: {} }) });
    assert.equal(reused.created, false);
    assert.deepEqual(reused.warning, { code: "dirty_after_provision", paths: ["my file.txt", "new name.txt"] });
  } finally {
    repo.cleanup();
  }
});

// A GIT_DIR pointing at the main checkout must not hide the target worktree's dirt.
test("ensure: dirty_after_provision ignores an inherited GIT_DIR", async () => {
  const repo = makeRepo();
  const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
  try {
    process.env.GIT_DIR = path.join(repo.root, ".git");
    process.env.GIT_WORK_TREE = repo.root;
    const provision = ({ worktreePath }) => {
      writeFileSync(path.join(worktreePath, "provision-leftover.txt"), "x\n");
      return { ok: true, actions: [], summary: {} };
    };
    const res = await ensureWorktree({ repoRoot: repo.root, issue: 2854 }, { provision });
    assert.deepEqual(res.warning, { code: "dirty_after_provision", paths: ["provision-leftover.txt"] });
  } finally {
    for (const [k, v] of [["GIT_DIR", saved.dir], ["GIT_WORK_TREE", saved.tree]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    repo.cleanup();
  }
});

test("ensure: a reused worktree reinstalls when the lockfile changed since the last install, and not otherwise", async () => {
  const repo = makeRepo();
  try {
    commitBunLock(repo);
    const created = await ensureWorktree({ repoRoot: repo.root, issue: 26 }, { installDeps: () => ({ ok: true }) });
    const unchanged = await ensureWorktree({ repoRoot: repo.root, issue: 26 }, { installDeps: () => assert.fail("must not install when deps are unchanged") });
    assert.equal(unchanged.deps, undefined);
    writeFileSync(path.join(created.path, "bun.lock"), `${BUN_LOCK}\n// new dep\n`);
    const calls = [];
    const reused = await ensureWorktree({ repoRoot: repo.root, issue: 26 }, { installDeps: (cwd) => { calls.push(cwd); return { ok: true }; } });
    assert.deepEqual(calls, [created.path]);
    assert.deepEqual(reused.deps, { ran: true, ok: true });
    const again = await ensureWorktree({ repoRoot: repo.root, issue: 26 }, { installDeps: () => assert.fail("stamp must be refreshed after the install") });
    assert.equal(again.deps, undefined);
  } finally {
    repo.cleanup();
  }
});
