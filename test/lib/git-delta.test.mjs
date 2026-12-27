import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { captureChangedFilesBetween, captureMainRelativeChangedFilesSince, isBaseOnlyMergeSince } from "../../scripts/lib/git-delta.mjs";

// Scrub inherited git config / leaked repo pointers so host-side signing, hooks,
// or an exported GIT_DIR cannot steer these fixtures (same convention as the
// other CLI git-fixture tests).
const GIT_FIXTURE_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
};

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_FIXTURE_ENV });
}

async function write(root, rel, content) {
  const abs = path.join(root, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf8");
}

// Build a repo that mimics a base-move re-gate. main and the PR branch touch
// DIFFERENT files, so the base-move merge is a clean integrate-only advance:
//   fork:      foo.mjs=v1, other.mjs=v1, docs/guide.md
//   prevHead:  PR edits docs/guide.md only (reviewed there); foo/other stay v1
//   main:      another PR merges other.mjs=v2 (already-merged main commit)
//   base-move: PR branch merges origin/main → head has other.mjs=v2 (== main)
// So the ONLY file changed since prevHead is other.mjs, which is already on main
// at head → the main-relative delta is empty (integrate-only).
// `prExtra` mutates the branch AFTER the merge to add a genuine PR-own change.
// `mainRename` (issue 2292): instead of editing other.mjs's content on main, RENAME
// it there (byte-identical content) — so the base-move merge replays a rename
// from already-merged main, exercising the rename-status columns in
// captureMainRelativeChangedFilesSince's per-line parse.
async function makeBaseMoveRepo({ prExtra, mainRename = false, round1Extra = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "git-delta-basemove-"));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  // Fork point on main.
  await write(root, "src/foo.mjs", "export const foo = 1;\n");
  await write(root, "src/other.mjs", "export const other = 1;\n");
  await write(root, "docs/guide.md", "# Guide\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "fork"]);
  const fork = git(root, ["rev-parse", "HEAD"]).trim();

  // PR branch reviewed at prevHead: touches docs/guide.md only.
  git(root, ["checkout", "-q", "-b", "pr", fork]);
  await write(root, "docs/guide.md", "# Guide\n\nPR edit.\n");
  if (round1Extra) await write(root, round1Extra, "export const added = 1;\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "PR round 1 (reviewed)"]);
  const prevHead = git(root, ["rev-parse", "HEAD"]).trim().toLowerCase();

  // main advances: another PR merged other.mjs=v2 (a file the PR never touched),
  // OR (mainRename) renamed it with no content change.
  git(root, ["checkout", "-q", "main"]);
  if (mainRename) {
    git(root, ["mv", "src/other.mjs", "src/other-renamed.mjs"]);
    git(root, ["commit", "-q", "-m", "other PR renamed on main"]);
  } else {
    await write(root, "src/other.mjs", "export const other = 2;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "other PR merged to main"]);
  }
  // Simulate the remote-tracking ref the resolver excludes against.
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  // Base-move: PR branch merges origin/main. Clean (disjoint files), auto-commit.
  git(root, ["checkout", "-q", "pr"]);
  git(root, ["merge", "-q", "--no-edit", "origin/main"]);

  if (prExtra) await prExtra(root);
  const headSha = git(root, ["rev-parse", "HEAD"]).trim().toLowerCase();
  return { root, prevHead, headSha };
}

test("integrate-only base-move: main-relative delta drops already-merged main files (empty, reduced)", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    // Raw two-dot delta wrongly includes other.mjs (a merged-main file) → would
    // force code angles to re-run and deadlock.
    const twoDot = await captureChangedFilesBetween({ base: prevHead, repoRoot: root });
    assert.ok(twoDot.changedFiles.includes("src/other.mjs"), "two-dot delta includes the merged-main file (the bug)");

    // Main-relative delta excludes it: other.mjs's HEAD blob == origin/main's.
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.equal(mainRel.reduced, true, "origin/main resolved → reduction ran");
    assert.deepEqual(mainRel.changedFiles, [], "integrate-only base-move contributes no PR-own surface");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("incrementalFiles keeps both rename and copy endpoints before base reduction", async () => {
  for (const status of ["R100", "C100"]) {
    const runGit = async (args) => {
      if (args.includes("--name-status")) {
        const range = args.at(-1);
        return { code: 0, stdout: range === "old..HEAD" || range === "abc123..origin/main" ? `${status}\t.devloops\tother.txt\n` : "", stderr: "" };
      }
      return { code: 0, stdout: "abc123\n", stderr: "" };
    };
    const delta = await captureMainRelativeChangedFilesSince({ base: "old", repoRoot: "/unused", runGit });
    assert.deepEqual(delta.changedFiles, []);
    assert.deepEqual(delta.incrementalFiles, [".devloops", "other.txt"]);

    // mainRef does not resolve (rev-parse exits 1): the unreduced fallback must still carry incrementalFiles.
    const runGitNoMain = async (args) => {
      if (args.includes("--name-status")) return runGit(args);
      return { code: 1, stdout: "", stderr: "" };
    };
    const fallback = await captureMainRelativeChangedFilesSince({ base: "old", repoRoot: "/unused", runGit: runGitNoMain });
    assert.equal(fallback.reduced, false);
    assert.deepEqual(fallback.incrementalFiles, [".devloops", "other.txt"]);
  }
});

test("genuine PR-own commit after the base-move still appears in the main-relative delta (fail closed)", async () => {
  const { root, prevHead } = await makeBaseMoveRepo({
    prExtra: async (r) => {
      await write(r, "src/bar.mjs", "export const bar = 1;\n");
      git(r, ["add", "-A"]);
      git(r, ["commit", "-q", "-m", "PR-own new code"]);
    },
  });
  try {
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.equal(mainRel.reduced, true);
    assert.ok(mainRel.changedFiles.includes("src/bar.mjs"), "a real PR-own change is kept → its angle re-runs");
    assert.ok(!mainRel.changedFiles.includes("src/other.mjs"), "the merged-main file stays excluded");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a PR-side revert toward main stays PR-own", async () => {
  const { root, prevHead } = await makeBaseMoveRepo({
    prExtra: async (r) => {
      await write(r, "docs/guide.md", "# Guide\n");
      git(r, ["add", "-A"]);
      git(r, ["commit", "-q", "-m", "PR reverts its guide edit"]);
    },
  });
  try {
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.deepEqual(mainRel.changedFiles, ["docs/guide.md"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a PR-side delete toward main stays PR-own", async () => {
  const { root, prevHead } = await makeBaseMoveRepo({
    round1Extra: "src/added.mjs",
    prExtra: async (r) => {
      git(r, ["rm", "-q", "src/added.mjs"]);
      git(r, ["commit", "-q", "-m", "PR deletes its added file"]);
    },
  });
  try {
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.deepEqual(mainRel.changedFiles, ["src/added.mjs"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PR-own rename after the base-move is kept (hasRename: true, reduced: true)", async () => {
  const { root, prevHead } = await makeBaseMoveRepo({
    prExtra: async (r) => {
      git(r, ["mv", "src/foo.mjs", "src/foo-renamed.mjs"]);
      git(r, ["commit", "-q", "-m", "PR-own rename"]);
    },
  });
  try {
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.equal(mainRel.reduced, true);
    assert.ok(mainRel.changedFiles.includes("src/foo-renamed.mjs"), "a PR-own rename destination is kept");
    assert.equal(mainRel.hasRename, true, "a surviving PR-own rename sets hasRename");
    assert.deepEqual(mainRel.renameSources, ["src/foo.mjs"], "the source of a kept rename is returned");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a rename replayed from already-merged main is excluded (hasRename: false, reduced: true)", async () => {
  const { root, prevHead } = await makeBaseMoveRepo({ mainRename: true });
  try {
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.equal(mainRel.reduced, true);
    assert.ok(!mainRel.changedFiles.includes("src/other-renamed.mjs"), "a rename replayed from already-merged main is excluded");
    assert.equal(mainRel.hasRename, false, "an excluded rename does not force RENAME_ONLY angles to re-run");
    assert.deepEqual(mainRel.renameSources, [], "an excluded rename returns no source");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a PR-own rename whose destination is byte-identical to an existing main file is still kept (hasRename: true, no fail-open) (#2292)", async () => {
  // Fail-open edge: the PR renames src.mjs -> dest.mjs, but dest.mjs already
  // exists byte-identical on main. `git diff origin/main..HEAD` then reports
  // only the DELETED source path (dest is unchanged vs main), so keying the
  // exclusion on the destination alone would drop this genuine PR-own rename,
  // leave hasRename false, and wrongly carry the RENAME_ONLY angles. Checking
  // the source endpoint too keeps it.
  const root = await mkdtemp(path.join(os.tmpdir(), "git-delta-renamedup-"));
  try {
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "user.name", "Test"]);
    // Fork: src/src.mjs exists; no dest yet.
    await write(root, "src/src.mjs", "export const same = 1;\n");
    await write(root, "docs/guide.md", "# Guide\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "fork"]);
    const fork = git(root, ["rev-parse", "HEAD"]).trim();

    // PR branch reviewed at prevHead: edits docs only (no dest, still has src).
    git(root, ["checkout", "-q", "-b", "pr", fork]);
    await write(root, "docs/guide.md", "# Guide\n\nPR edit.\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "PR round 1 (reviewed)"]);
    const prevHead = git(root, ["rev-parse", "HEAD"]).trim().toLowerCase();

    // main adds src/dest.mjs with the SAME content the PR will rename src into.
    git(root, ["checkout", "-q", "main"]);
    await write(root, "src/dest.mjs", "export const same = 1;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "another PR added dest.mjs on main"]);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    // Base-move + PR-own rename src.mjs -> dest.mjs (dest now byte-identical to main).
    git(root, ["checkout", "-q", "pr"]);
    git(root, ["merge", "-q", "--no-edit", "origin/main"]);
    git(root, ["mv", "-f", "src/src.mjs", "src/dest.mjs"]);
    git(root, ["commit", "-q", "-m", "PR-own rename onto an existing main path"]);

    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.equal(mainRel.reduced, true);
    assert.equal(mainRel.hasRename, true, "a genuine PR-own rename must set hasRename even when its destination matches main");
    assert.ok(mainRel.changedFiles.includes("src/dest.mjs"), "the PR-own rename destination is kept");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("delta stays INCREMENTAL, not absolute: a file the PR touched BEFORE prevHead is not re-surfaced", async () => {
  // AC#4: the delta must be incremental (since prevHead), not the absolute PR
  // diff. docs/guide.md was edited in PR round 1 (at prevHead) and never again;
  // the absolute origin/main...HEAD diff would still show it, but the
  // incremental main-relative delta must not.
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.ok(!mainRel.changedFiles.includes("docs/guide.md"), "a file untouched SINCE prevHead is not re-surfaced (proves incremental, not absolute)");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("falls back to the plain two-dot delta when origin/main does not resolve (reduced: false)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "git-delta-nomain-"));
  try {
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "user.name", "Test"]);
    await write(root, "src/foo.mjs", "export const foo = 1;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "base"]);
    const prevHead = git(root, ["rev-parse", "HEAD"]).trim().toLowerCase();
    await write(root, "src/foo.mjs", "export const foo = 2;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "delta"]);

    const mainRel = await captureMainRelativeChangedFilesSince({ base: prevHead, mainRef: "origin/main", repoRoot: root });
    assert.equal(mainRel.reduced, false, "no origin/main → cannot reduce");
    assert.deepEqual(mainRel.changedFiles, ["src/foo.mjs"], "falls back to the raw two-dot incremental delta");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ADR 0197: isBaseOnlyMergeSince fixtures. Each rewinds the PR branch to prevHead and rebuilds the head by hand.
async function mainCommit(root, rel, content) {
  git(root, ["checkout", "-q", "main"]);
  await write(root, rel, content);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", `main edits ${rel}`]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, ["checkout", "-q", "pr"]);
}

async function baseOnly(root, prevHead, overrides = {}) {
  return isBaseOnlyMergeSince({ fromHead: prevHead, head: git(root, ["rev-parse", "HEAD"]).trim(), mainRef: "origin/main", repoRoot: root, ...overrides });
}

test("isBaseOnlyMergeSince: a clean base merge is base-only, also after the base advances over a merged file", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    assert.equal(await baseOnly(root, prevHead), true);
    await mainCommit(root, "src/other.mjs", "export const other = 3;\n");
    assert.equal(await baseOnly(root, prevHead), true, "compares against the merged base point, not the moving tip");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: an evil merge that edits a PR file is not base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    git(root, ["reset", "-q", "--hard", prevHead]);
    git(root, ["merge", "-q", "--no-commit", "--no-ff", "origin/main"]);
    await write(root, "docs/guide.md", "# Guide\n\nPR edit.\n\nSmuggled in the merge.\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "evil merge"]);
    assert.equal(await baseOnly(root, prevHead), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: a merge that takes the base version of a PR-changed file is not base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    git(root, ["reset", "-q", "--hard", prevHead]);
    await mainCommit(root, "docs/guide.md", "# Guide\n\nMain edit.\n");
    git(root, ["merge", "-q", "--no-edit", "-X", "theirs", "origin/main"]);
    assert.equal(git(root, ["show", "HEAD:docs/guide.md"]), "# Guide\n\nMain edit.\n");
    assert.equal(await baseOnly(root, prevHead), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: a merge of a base that made the same change to a PR file is base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    git(root, ["reset", "-q", "--hard", prevHead]);
    await mainCommit(root, "docs/guide.md", "# Guide\n\nPR edit.\n");
    git(root, ["merge", "-q", "--no-edit", "origin/main"]);
    assert.equal(git(root, ["show", "HEAD:docs/guide.md"]), "# Guide\n\nPR edit.\n");
    assert.equal(await baseOnly(root, prevHead), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: a merge that discards only the file whose name ends in a space is not base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    git(root, ["reset", "-q", "--hard", prevHead]);
    await write(root, "src/a.mjs", "export const a = 1;\n");
    await write(root, "src/a.mjs ", "export const spaced = 1;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "pr adds both names"]);
    const prHead = git(root, ["rev-parse", "HEAD"]).trim();
    await mainCommit(root, "src/a.mjs ", "export const spaced = 2;\n");
    git(root, ["merge", "-q", "--no-edit", "-X", "theirs", "origin/main"]);
    assert.equal(git(root, ["show", "HEAD:src/a.mjs "]), "export const spaced = 2;\n");
    assert.equal(await baseOnly(root, prHead), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: a non-ancestor fromHead and an unresolved mainRef are not base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    const stray = git(root, ["commit-tree", "HEAD^{tree}", "-m", "stray"]).trim();
    assert.equal(await baseOnly(root, stray), false);
    assert.equal(await baseOnly(root, prevHead, { mainRef: "origin/missing" }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: under diff.ignoreSubmodules=all a merge that drops the PR's gitlink is not base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    git(root, ["config", "diff.ignoreSubmodules", "all"]);
    git(root, ["reset", "-q", "--hard", prevHead]);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${prevHead},vendor/sub`]);
    git(root, ["commit", "-q", "-m", "PR gitlink"]);
    const gitlinkHead = git(root, ["rev-parse", "HEAD"]).trim().toLowerCase();
    git(root, ["merge", "-q", "--no-commit", "--no-ff", "origin/main"]);
    git(root, ["rm", "-q", "--cached", "vendor/sub"]);
    git(root, ["commit", "-q", "-m", "merge that drops the gitlink"]);
    assert.equal(await baseOnly(root, gitlinkHead), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isBaseOnlyMergeSince: under diff.ignoreSubmodules=all a merge that updates the PR's gitlink is not base-only", async () => {
  const { root, prevHead } = await makeBaseMoveRepo();
  try {
    git(root, ["config", "diff.ignoreSubmodules", "all"]);
    git(root, ["reset", "-q", "--hard", prevHead]);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${prevHead},vendor/sub`]);
    git(root, ["commit", "-q", "-m", "PR gitlink"]);
    const gitlinkHead = git(root, ["rev-parse", "HEAD"]).trim().toLowerCase();
    const mainSha = git(root, ["rev-parse", "origin/main"]).trim();
    git(root, ["merge", "-q", "--no-commit", "--no-ff", "origin/main"]);
    git(root, ["update-index", "--cacheinfo", `160000,${mainSha},vendor/sub`]);
    git(root, ["commit", "-q", "-m", "merge that moves the gitlink"]);
    assert.equal(git(root, ["rev-parse", "HEAD:vendor/sub"]).trim(), mainSha);
    assert.equal(await baseOnly(root, gitlinkHead), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
