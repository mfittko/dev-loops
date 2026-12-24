import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  resolveWorktreePath,
  WORKTREE_NAMESPACE,
} from "../src/loop/handoff-envelope.mjs";

test("resolveWorktreePath: issue → namespaced no-suffix path", () => {
  assert.equal(
    resolveWorktreePath({ repoRoot: "/repo", kind: "issue", number: 909 }),
    "/repo/tmp/worktrees/dev-loops/issue-909",
  );
});

test("resolveWorktreePath: pr → namespaced no-suffix path", () => {
  assert.equal(
    resolveWorktreePath({ repoRoot: "/repo", kind: "pr", number: 908 }),
    "/repo/tmp/worktrees/dev-loops/pr-908",
  );
});

test("resolveWorktreePath: normalizes kind case", () => {
  assert.equal(
    resolveWorktreePath({ repoRoot: "/repo", kind: "ISSUE", number: 1 }),
    "/repo/tmp/worktrees/dev-loops/issue-1",
  );
});

test("resolveWorktreePath: namespace constant matches path", () => {
  const p = resolveWorktreePath({ repoRoot: "/repo", kind: "issue", number: 1 });
  assert.ok(p.includes(`/${WORKTREE_NAMESPACE}/`));
});

test("resolveWorktreePath: rejects missing repoRoot", () => {
  assert.throws(() => resolveWorktreePath({ kind: "issue", number: 1 }), /repoRoot/);
});

test("resolveWorktreePath: rejects bad kind", () => {
  assert.throws(() => resolveWorktreePath({ repoRoot: "/r", kind: "branch", number: 1 }), /kind/);
});

test("resolveWorktreePath: rejects non-positive number", () => {
  assert.throws(() => resolveWorktreePath({ repoRoot: "/r", kind: "issue", number: 0 }), /number/);
});

test("resolveWorktreePath: slug → namespaced path", () => {
  for (const slug of ["x", "release-v1.3.0", "A_b.c-1"]) {
    assert.equal(resolveWorktreePath({ repoRoot: "/repo", slug }), `/repo/tmp/worktrees/dev-loops/${slug}`);
  }
});

test("resolveWorktreePath: rejects a slug outside the allowed form and names it as the recovery", () => {
  for (const slug of ["", "../x", "a/b", "a\\b", ".x", "-x", "a b", "x\n", 7]) {
    assert.throws(
      () => resolveWorktreePath({ repoRoot: "/repo", slug }),
      (err) => err.recovery === "Rerun with a slug that matches ^[A-Za-z0-9][A-Za-z0-9._-]*$" && /slug/.test(err.message),
      JSON.stringify(slug),
    );
  }
});
