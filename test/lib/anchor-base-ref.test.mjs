import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "bun:test";
import { anchorBaseRef, isBranchName, normalizeBaseBranch } from "../../scripts/lib/anchor-base-ref.mts";

test("anchors only bare branches with an origin commit, isolated to repoRoot", () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "anchor-base-"));
  const git = (...args) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
  try {
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--no-gpg-sign", "-q", "--allow-empty", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    assert.equal(anchorBaseRef("main", { repoRoot }), "origin/main");
    git("update-ref", "refs/remotes/origin/integration/v2", "HEAD");
    assert.equal(anchorBaseRef("integration/v2", { repoRoot }), "origin/integration/v2");
    // These stay unchanged even when a same-named ref exists under origin.
    git("update-ref", "refs/remotes/origin/origin/main", "HEAD");
    git("update-ref", "refs/remotes/origin/refs/heads/main", "HEAD");
    for (const ref of ["origin/main", "refs/heads/main", "a".repeat(40), "HEAD~1", "HEAD", "main^", "main@{0}", "missing", "topic/branch", ""]) {
      assert.equal(anchorBaseRef(ref, { repoRoot }), ref);
    }
    assert.throws(() => anchorBaseRef("main", { repoRoot: path.join(repoRoot, "absent") }));
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("normalizeBaseBranch strips one origin prefix; isBranchName keeps short hex names as branches", () => {
  for (const ref of ["main", "origin/main", "refs/heads/main", "refs/remotes/origin/main"]) assert.equal(normalizeBaseBranch(ref), "main");
  assert.equal(normalizeBaseBranch("upstream/main"), "upstream/main");
  assert.equal(isBranchName("beef"), true);
  assert.equal(isBranchName("abc12"), true);
  assert.equal(isBranchName("HEAD~1"), false);
  for (const ok of ["team@v2", "release@2"]) assert.equal(isBranchName(ok), true, ok);
  for (const bad of ["a@{1}", "@"]) assert.equal(isBranchName(bad), false, bad);
});
