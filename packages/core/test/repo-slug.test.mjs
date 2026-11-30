import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import {
  dedupeRepoSlugOptions,
  isSafeRepoSegment,
  normalizeRepoSlug,
  parseRepoSlug,
  parseRepoSlugParts,
  repoSlugEquals,
  tryNormalizeRepoSlug,
  detectRepoSlug,
} from "../src/github/repo-slug.mjs";

// ---------------------------------------------------------------------------
// isSafeRepoSegment
// ---------------------------------------------------------------------------

test("isSafeRepoSegment accepts a normal segment", () => {
  assert.equal(isSafeRepoSegment("owner"), true);
  assert.equal(isSafeRepoSegment("my-repo"), true);
  assert.equal(isSafeRepoSegment("Repo.Name"), true);
});

test("isSafeRepoSegment rejects empty string", () => {
  assert.equal(isSafeRepoSegment(""), false);
});

test("isSafeRepoSegment rejects dot segments", () => {
  assert.equal(isSafeRepoSegment("."), false);
  assert.equal(isSafeRepoSegment(".."), false);
});

test("isSafeRepoSegment rejects segments with slashes or backslashes", () => {
  assert.equal(isSafeRepoSegment("a/b"), false);
  assert.equal(isSafeRepoSegment("a\\b"), false);
});

test("isSafeRepoSegment rejects segments with whitespace", () => {
  assert.equal(isSafeRepoSegment("a b"), false);
  assert.equal(isSafeRepoSegment(" owner"), false);
});

// ---------------------------------------------------------------------------
// parseRepoSlug / parseRepoSlugParts
// ---------------------------------------------------------------------------

test("parseRepoSlug returns owner and name", () => {
  assert.deepEqual(parseRepoSlug("owner/repo"), { owner: "owner", name: "repo" });
});

test("parseRepoSlug lowercases when option is set", () => {
  assert.deepEqual(parseRepoSlug("Owner/Repo", { lowercase: true }), { owner: "owner", name: "repo" });
});

test("parseRepoSlug trims surrounding whitespace", () => {
  assert.deepEqual(parseRepoSlug("  owner/repo  "), { owner: "owner", name: "repo" });
});

test("parseRepoSlug throws for non-string", () => {
  assert.throws(() => parseRepoSlug(null), /--repo must match/);
});

test("parseRepoSlug throws for missing name part", () => {
  assert.throws(() => parseRepoSlug("owner"), /--repo must match/);
});

test("parseRepoSlug throws for extra slash", () => {
  assert.throws(() => parseRepoSlug("owner/repo/extra"), /--repo must match/);
});

test("parseRepoSlugParts uses custom error message", () => {
  assert.throws(() => parseRepoSlugParts(42, { errorMessage: "custom error" }), /custom error/);
});

// ---------------------------------------------------------------------------
// normalizeRepoSlug (strict)
// ---------------------------------------------------------------------------

test("normalizeRepoSlug returns lowercase owner/name", () => {
  assert.equal(normalizeRepoSlug("Owner/Repo"), "owner/repo");
});

test("normalizeRepoSlug trims surrounding whitespace", () => {
  assert.equal(normalizeRepoSlug("  owner/repo  "), "owner/repo");
});

test("normalizeRepoSlug throws for non-string", () => {
  assert.throws(() => normalizeRepoSlug(null), /repo must match/);
});

test("normalizeRepoSlug throws for bare owner without name", () => {
  assert.throws(() => normalizeRepoSlug("owner"), /repo must match/);
});

// ---------------------------------------------------------------------------
// tryNormalizeRepoSlug (lenient)
// ---------------------------------------------------------------------------

test("tryNormalizeRepoSlug returns null for non-string", () => {
  assert.equal(tryNormalizeRepoSlug(null), null);
  assert.equal(tryNormalizeRepoSlug(undefined), null);
  assert.equal(tryNormalizeRepoSlug(42), null);
});

test("tryNormalizeRepoSlug returns null for empty string", () => {
  assert.equal(tryNormalizeRepoSlug(""), null);
  assert.equal(tryNormalizeRepoSlug("   "), null);
});

test("tryNormalizeRepoSlug lowercases and trims valid slug", () => {
  assert.equal(tryNormalizeRepoSlug("Owner/Repo"), "owner/repo");
  assert.equal(tryNormalizeRepoSlug("  owner/repo  "), "owner/repo");
});

test("tryNormalizeRepoSlug does not validate owner/name structure", () => {
  assert.equal(tryNormalizeRepoSlug("bareword"), "bareword");
});

// ---------------------------------------------------------------------------
// repoSlugEquals
// ---------------------------------------------------------------------------

test("repoSlugEquals returns true for identical slugs", () => {
  assert.equal(repoSlugEquals("owner/repo", "owner/repo"), true);
});

test("repoSlugEquals is case-insensitive", () => {
  assert.equal(repoSlugEquals("Owner/Repo", "owner/repo"), true);
});

test("repoSlugEquals trims surrounding whitespace", () => {
  assert.equal(repoSlugEquals(" owner/repo ", "owner/repo"), true);
});

test("repoSlugEquals returns false for different slugs", () => {
  assert.equal(repoSlugEquals("owner/repo", "other/repo"), false);
});

test("repoSlugEquals returns false when left is null", () => {
  assert.equal(repoSlugEquals(null, "owner/repo"), false);
});

test("repoSlugEquals returns false when right is null", () => {
  assert.equal(repoSlugEquals("owner/repo", null), false);
});

test("repoSlugEquals returns true for two nulls (identity)", () => {
  assert.equal(repoSlugEquals(null, null), true);
});

// ---------------------------------------------------------------------------
// dedupeRepoSlugOptions
// ---------------------------------------------------------------------------

test("dedupeRepoSlugOptions returns unique entries in order", () => {
  assert.deepEqual(dedupeRepoSlugOptions(["owner/repo", "other/repo"]), ["owner/repo", "other/repo"]);
});

test("dedupeRepoSlugOptions dedupes case-insensitively keeping first occurrence", () => {
  assert.deepEqual(
    dedupeRepoSlugOptions([" Owner/Repo ", "owner/repo", "other/repo"]),
    ["Owner/Repo", "other/repo"],
  );
});

test("dedupeRepoSlugOptions skips non-strings", () => {
  assert.deepEqual(dedupeRepoSlugOptions([null, "owner/repo", 42, undefined]), ["owner/repo"]);
});

test("dedupeRepoSlugOptions skips empty/whitespace-only strings", () => {
  assert.deepEqual(dedupeRepoSlugOptions(["", "  ", "owner/repo"]), ["owner/repo"]);
});

test("dedupeRepoSlugOptions returns empty array for empty input", () => {
  assert.deepEqual(dedupeRepoSlugOptions([]), []);
});
// ---------------------------------------------------------------------------
// detectRepoSlug
// ---------------------------------------------------------------------------

test("detectRepoSlug returns owner/repo from git remote", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "https://github.com/owner/repo.git"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, "owner/repo");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns null for a remote whose owner or name is unsafe", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    const { GIT_DIR: _d, GIT_WORK_TREE: _w, ...env } = process.env;
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore", env });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "git@github.com:own er/repo.git"], { env });
    assert.equal(detectRepoSlug(tmpDir), null);
    execFileSync("git", ["-C", tmpDir, "remote", "set-url", "origin", "git@github.com:own/repo.git"], { env });
    assert.equal(detectRepoSlug(tmpDir), "own/repo");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug ignores an ambient GIT_DIR", () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  const saved = process.env.GIT_DIR;
  try {
    for (const [dir, slug] of [[a, "owner/a"], [b, "owner/b"]]) {
      execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["-C", dir, "remote", "add", "origin", `https://github.com/${slug}.git`]);
    }
    process.env.GIT_DIR = path.join(b, ".git");
    assert.equal(detectRepoSlug(a), "owner/a");
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns null for non-git directory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    assert.equal(detectRepoSlug(tmpDir), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns null when no origin remote", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns null for unparseable remote URL", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    // URL with no recognizable owner/name pair after the final : or /
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "https://example.com"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns owner/repo from an HTTPS github.com remote without a .git suffix", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "https://github.com/owner/name"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, "owner/name");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns owner/repo from an SSH scp-style github.com remote", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "git@github.com:owner/name.git"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, "owner/name");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns owner/repo from an ssh:// github.com remote", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "ssh://git@github.com/owner/name.git"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, "owner/name");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns null for a non-github.com HTTPS remote", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "https://gitlab.com/owner/repo.git"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detectRepoSlug returns null for a non-github.com scp-style remote", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-slug-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["-C", tmpDir, "remote", "add", "origin", "git@bitbucket.org:owner/name.git"]);
    const slug = detectRepoSlug(tmpDir);
    assert.equal(slug, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
