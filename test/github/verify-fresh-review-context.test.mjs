import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { renderRequiredReadLine } from "../../scripts/github/_gate-context-reader.mts";

const scriptPath = path.resolve("scripts/github/verify-fresh-review-context.mts");

function runScript(args = [], opts = {}) {
  return spawnSync("node", [scriptPath, ...args], {
    encoding: "utf8",
    ...opts,
  });
}

test("verify-fresh-review-context exits 0 on first run (fresh context)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(["--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.ok, true);
    assert.equal(output.fresh, true);
    assert.equal(output.sentinelCreated, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context exits 1 when sentinel already exists", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    await writeFile(
      path.join(tmpDir, "tmp", "checkpoint-context-sentinel.json"),
      JSON.stringify({ createdAt: "2026-01-01T00:00:00.000Z", pid: 1 }) + "\n",
      "utf8"
    );
    const result = runScript(["--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.ok, true);
    assert.equal(output.fresh, false);
    assert.ok(output.reason.includes("sentinel already exists"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --help prints usage and exits 0", async () => {
  const result = runScript(["--help"]);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes("verify-fresh-review-context.mjs"));
});

test("verify-fresh-review-context creates tmp dir if needed", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    const result = runScript(["--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context second run in same dir detects contamination", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const r1 = runScript(["--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r1.status, 0);
    assert.equal(JSON.parse(r1.stdout.trim()).fresh, true);

    const r2 = runScript(["--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r2.status, 1);
    assert.equal(JSON.parse(r2.stdout.trim()).fresh, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --scope isolates parallel reviewers in same CWD", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });

    const r1 = runScript(["--scope", "angle-coverage", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(JSON.parse(r1.stdout.trim()).fresh, true);

    const r2 = runScript(["--scope", "angle-correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(JSON.parse(r2.stdout.trim()).fresh, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --scope re-run with same scope detects contamination", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });

    const r1 = runScript(["--scope", "angle-correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r1.status, 0);
    assert.equal(JSON.parse(r1.stdout.trim()).fresh, true);

    const r2 = runScript(["--scope", "angle-correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r2.status, 1);
    assert.equal(JSON.parse(r2.stdout.trim()).fresh, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// RFC-2 reconciliation (#895): the injected neutral builder bundle is the
// INTENDED seed (allowed), while main-agent / cross-session state bleed still
// fails closed.
// ---------------------------------------------------------------------------

test("RFC-2: a reviewer seeded with the neutral gate-context bundle is NOT flagged as contaminated", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    // Simulate the build-once neutral bundle being present in the workspace:
    // the gate-context artifact + .diff written by write-gate-context.mjs. These
    // are the INTENDED seed for the reviewer and must NOT count as contamination.
    const ctxDir = path.join(tmpDir, "tmp", "gate-context", "owner-repo", "pr-1");
    await mkdir(ctxDir, { recursive: true });
    await writeFile(
      path.join(ctxDir, "draft_gate-abc1234.json"),
      JSON.stringify({ adjacentCode: { files: [] }, scope: { diffPath: "x.diff" } }) + "\n",
      "utf8",
    );
    await writeFile(path.join(ctxDir, "draft_gate-abc1234.diff"), "diff --git a/x b/x\n", "utf8");

    // First scoped-reviewer run in a fresh session: must be fresh despite the
    // neutral bundle existing on disk.
    const result = runScript(["--scope", "draft-gate-coverage", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, true);
    assert.equal(output.sentinelCreated, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("RFC-2: genuine cross-session state bleed (prior reviewer sentinel for the same scope) still fails closed", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    // The neutral bundle is present (allowed)...
    const ctxDir = path.join(tmpDir, "tmp", "gate-context", "owner-repo", "pr-1");
    await mkdir(ctxDir, { recursive: true });
    await writeFile(
      path.join(ctxDir, "draft_gate-abc1234.json"),
      JSON.stringify({ adjacentCode: { files: [] } }) + "\n",
      "utf8",
    );
    // ...but a prior reviewer session for the SAME scope already ran (sentinel
    // present) — that is cross-session state bleed and must fail closed.
    await writeFile(
      path.join(tmpDir, "tmp", "checkpoint-context-sentinel-draft-gate-coverage.json"),
      JSON.stringify({ createdAt: "2026-01-01T00:00:00.000Z", pid: 1, scope: "draft-gate-coverage" }) + "\n",
      "utf8",
    );
    const result = runScript(["--scope", "draft-gate-coverage", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, false);
    assert.ok(output.reason.includes("sentinel already exists"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --scope rejects path traversal", async () => {
  const result = runScript(["--scope", "../../.git/config", "--prefix-hash", "a".repeat(64)]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(JSON.parse(result.stderr).error, /^Invalid --scope value "\.\.\/\.\.\/\.git\/config": must be non-empty/);
});

test("verify-fresh-review-context --scope rejects empty value", async () => {
  const result = runScript(["--scope", "", "--prefix-hash", "a".repeat(64)]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(JSON.parse(result.stderr).error, /^Missing value for --scope/);
});

test("verify-fresh-review-context --scope rejects values with slashes", async () => {
  const result = runScript(["--scope", "foo/bar", "--prefix-hash", "a".repeat(64)]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(JSON.parse(result.stderr).error, /^Invalid --scope value "foo\/bar": must be non-empty/);
});

// Issue #1957: a gate-group scope hand-composed from the underscore gate id
// (draft_gate/pre_approval_gate) must validate on the FIRST attempt — no
// hyphen self-correction retry — and key the same sentinel as its hyphenated
// twin (both are the same dispatch unit).
test("verify-fresh-review-context accepts an underscore gate-id-derived group scope without retry", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    for (const scope of ["draft_gate-group-docs-surface", "pre_approval_gate-group-a"]) {
      const result = runScript(["--scope", scope, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout.trim()).fresh, true);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context keys the underscore and hyphen scope forms to one sentinel", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    // Underscore form runs first (fresh)...
    const r1 = runScript(["--scope", "draft_gate-group-docs-surface", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(JSON.parse(r1.stdout.trim()).fresh, true);
    // ...the already-hyphenated twin then hits the SAME sentinel (contamination).
    const r2 = runScript(["--scope", "draft-gate-group-docs-surface", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r2.status, 1, r2.stderr);
    assert.equal(JSON.parse(r2.stdout.trim()).fresh, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --scope with missing value fails closed", async () => {
  // --scope followed by another flag or nothing
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(["--scope", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 2, result.stderr);
    assert.match(JSON.parse(result.stderr).error, /^Missing value for --scope/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Head-keyed review rounds (#1095, closes #1108): sentinels are per review
// ROUND, keyed by the current head SHA (git rev-parse HEAD). A retry at a new
// head gets a fresh sentinel with no manual clear; a same-head re-entry still
// fails closed. When git is unavailable the key falls back to scope-only.
// ---------------------------------------------------------------------------

function makeGit(tmpDir) {
  // Scrub inherited global/system git config so commit signing, hooks, or
  // templates on the host cannot make these tests flaky (determinism review).
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  return (args) => {
    const r = spawnSync("git", args, { cwd: tmpDir, encoding: "utf8", env: gitEnv });
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
}

test("head round: same scope across commits passes on each new head, fails closed on same head", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const git = makeGit(tmpDir);
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "t@t.dev"]);
    git(["config", "user.name", "t"]);
    await writeFile(path.join(tmpDir, "a.txt"), "1", "utf8");
    git(["add", "-A"]);
    git(["commit", "-qm", "c1"]);
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });

    // Round auto-resolves to HEAD; first run fresh, keyed by the full head SHA.
    const r1 = runScript(["--scope", "correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r1.status, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout.trim());
    assert.equal(out1.fresh, true);
    assert.equal(out1.round, git(["rev-parse", "HEAD"]).stdout.trim());

    // Same head, same scope -> contamination fail-closed.
    const r1b = runScript(["--scope", "correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r1b.status, 1, r1b.stderr);
    const out1b = JSON.parse(r1b.stdout.trim());
    assert.equal(out1b.fresh, false);
    assert.match(out1b.recovery, /emit-fanout-dispatch\.mjs/);
    assert.match(out1b.recovery, /--pending --retry-crashed <unit>/);
    assert.match(out1b.recovery, /emitted unit name/);
    assert.match(out1b.recovery, /retire-gate-round\.mjs/);

    // New commit -> new head -> fresh again, no manual clear step.
    await writeFile(path.join(tmpDir, "a.txt"), "2", "utf8");
    git(["commit", "-qam", "c2"]);
    const r2 = runScript(["--scope", "correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(JSON.parse(r2.stdout.trim()).fresh, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// #1135: per-angle gate reviewers must not run in an isolated worktree that
// lacks the seeded gate-context bundle. --context-path makes that check
// mechanical: fail closed when the seeded artifact isn't present at the
// reviewer's cwd (which is exactly what an isolated worktree checked out
// from stale main would look like, since tmp/ is gitignored and
// worktree-local).
// ---------------------------------------------------------------------------

test("verify-fresh-review-context --context-path fails closed when the gate-context artifact is missing", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(
      ["--scope", "coverage", "--context-path", "tmp/gate-context/owner-repo/pr-1/draft_gate-abc1234.json", "--prefix-hash", "a".repeat(64)],
      { cwd: tmpDir }
    );
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.ok, true);
    assert.equal(output.fresh, false);
    assert.equal(output.gateContextPresent, false);
    assert.ok(output.reason.includes("gate-context artifact missing"));

    // The context-path check runs BEFORE sentinel creation, so a fail-closed
    // run must NOT burn the scope sentinel: a retry from the corrected
    // worktree/head (artifact now present, same cwd+scope+round) still passes
    // fresh. Reordering the checks (sentinel-first) would leave a sentinel
    // behind and falsely flag the corrected retry as contaminated.
    assert.equal(output.sentinelCreated, false);
    const ctxRelPath = "tmp/gate-context/owner-repo/pr-1/draft_gate-abc1234.json";
    await mkdir(path.join(tmpDir, "tmp", "gate-context", "owner-repo", "pr-1"), { recursive: true });
    await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify({ adjacentCode: { files: [] } }) + "\n", "utf8");
    const retry = runScript(["--scope", "coverage", "--context-path", ctxRelPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(retry.status, 0, retry.stderr);
    const retryOutput = JSON.parse(retry.stdout.trim());
    assert.equal(retryOutput.fresh, true);
    assert.equal(retryOutput.gateContextPresent, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --context-path passes through when the gate-context artifact is present", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    const ctxDir = path.join(tmpDir, "tmp", "gate-context", "owner-repo", "pr-1");
    await mkdir(ctxDir, { recursive: true });
    const ctxRelPath = "tmp/gate-context/owner-repo/pr-1/draft_gate-abc1234.json";
    await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify({ adjacentCode: { files: [] } }) + "\n", "utf8");
    const result = runScript(["--scope", "coverage", "--context-path", ctxRelPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, true);
    assert.equal(output.gateContextPresent, true);
    assert.equal(output.gateContextPath, ctxRelPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --context-path fails closed when the path resolves outside cwd (absolute path to another worktree)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const otherDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-other-wt-"));
  try {
    // A real bundle exists in a DIFFERENT worktree; an absolute path to it must
    // NOT pass the guard, or an isolated/stale reviewer could game worktree-locality.
    const ctxDir = path.join(otherDir, "tmp", "gate-context", "owner-repo", "pr-1");
    await mkdir(ctxDir, { recursive: true });
    const absPath = path.join(ctxDir, "draft_gate-abc1234.json");
    await writeFile(absPath, JSON.stringify({ adjacentCode: { files: [] } }) + "\n", "utf8");
    const result = runScript(["--scope", "coverage", "--context-path", absPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, false);
    assert.equal(output.gateContextPresent, false);
    assert.ok(output.reason.includes("outside the reviewer's working directory"), output.reason);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    await rm(otherDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --context-path fails closed on a ..-escaping path", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(
      ["--scope", "coverage", "--context-path", "../escape/gate-context/draft_gate-abc1234.json", "--prefix-hash", "a".repeat(64)],
      { cwd: tmpDir }
    );
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, false);
    assert.equal(output.gateContextPresent, false);
    assert.ok(output.reason.includes("outside the reviewer's working directory"), output.reason);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --context-path with missing value fails closed", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(["--context-path"], { cwd: tmpDir });
    assert.equal(result.status, 2, result.stderr);
    // Bind the assertion to the intended cause, not just any exit-2 parse error.
    assert.ok(result.stderr.includes("context-path"), result.stderr);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --context-path with a flag-like value fails closed (does not consume the next flag)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(["--context-path", "--scope", "coverage"], { cwd: tmpDir });
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes("context-path"), result.stderr);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// #1207: GATE-EXEC-BRIEFING-PREFIX enforcement — record a hash of the
// invariant briefing block on the reviewer's sentinel so
// verify-briefing-prefixes.mjs can compare it across reviewers.
// ---------------------------------------------------------------------------

test("--prefix-hash is recorded on the sentinel and echoed in the result", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "a".repeat(64);
    const result = runScript(["--scope", "coverage", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, true);
    assert.equal(output.prefixHash, hash);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--prefix-hash rejects a non-sha256-shaped value", async () => {
  const result = runScript(["--scope", "coverage", "--prefix-hash", "not-a-hash"]);
  assert.equal(result.status, 2, result.stderr);
});

test("--prefix-hash uppercase input is normalized to lowercase on the sentinel", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "AB".repeat(32);
    const result = runScript(["--scope", "coverage", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()).prefixHash, hash.toLowerCase());
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--prefix-file hashes the file's bytes (sha256) and records the digest", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    await writeFile(path.join(tmpDir, "prefix.txt"), "invariant block content", "utf8");
    const result = runScript(["--scope", "coverage", "--prefix-file", "prefix.txt"], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.match(output.prefixHash, /^[0-9a-f]{64}$/);

    // Deterministic: hashing the same bytes again (different scope, same file)
    // yields the SAME digest — the positive case verify-briefing-prefixes.mjs relies on.
    const result2 = runScript(["--scope", "other-angle", "--prefix-file", "prefix.txt"], { cwd: tmpDir });
    assert.equal(result2.status, 0, result2.stderr);
    assert.equal(JSON.parse(result2.stdout.trim()).prefixHash, output.prefixHash);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--prefix-file fails closed when the file is missing", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(["--scope", "coverage", "--prefix-file", "missing.txt"], { cwd: tmpDir });
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, false);
    assert.ok(output.reason.includes("unreadable"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--prefix-hash and --prefix-file are mutually exclusive", async () => {
  const result = runScript(["--scope", "coverage", "--prefix-hash", "a".repeat(64), "--prefix-file", "x.txt"]);
  assert.equal(result.status, 2, result.stderr);
});

test("without --prefix-hash/--prefix-file, the run is a usage error (#1618: prefix hash required on every path)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(["--scope", "coverage"], { cwd: tmpDir });
    // #1618 (AC5): a prefix hash is mandatory on every fresh-context reviewer
    // run, not only --same-head-retry. Before this, a first-run sentinel could
    // be created with NO recorded prefix hash — a hashless sentinel that the
    // fan-in never grandfathered. Requiring it at the producer means the fan-in's
    // count/hash checks (now wired by consolidate-fanin.mjs) have a well-formed
    // population to verify.
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--prefix-hash or --prefix-file is required on every fresh-context reviewer run/);
    assert.match(result.stderr, /GATE-EXEC-BRIEFING-PREFIX/);
    // No sentinel is created on a usage error.
    assert.equal(result.stdout.trim(), "");
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("head round: a stale pre-round (scope-only) sentinel does NOT block a new head (#1108)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const git = makeGit(tmpDir);
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "t@t.dev"]);
    git(["config", "user.name", "t"]);
    await writeFile(path.join(tmpDir, "a.txt"), "1", "utf8");
    git(["add", "-A"]);
    git(["commit", "-qm", "c1"]);
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    // Old-format sentinel from before head-keying — must not collide with the
    // head-keyed round (the #1108 stale-sentinel false positive).
    await writeFile(
      path.join(tmpDir, "tmp", "checkpoint-context-sentinel-correctness.json"),
      JSON.stringify({ createdAt: "2026-01-01T00:00:00.000Z", pid: 1, scope: "correctness" }) + "\n",
      "utf8"
    );
    const result = runScript(["--scope", "correctness", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()).fresh, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Sanctioned same-head PR-body-fix retry: a PR-body/description-only fix does
// not change the head SHA (the round key), so a same-scope + same-head
// re-entry would otherwise always trip the contamination guard. --same-head-retry
// permits ONE narrow exception, gated on the given prefix hash matching the
// existing sentinel's recorded one exactly (proof the seeded briefing bytes
// were NOT rebuilt, preserving the round's byte-identity invariant).
// ---------------------------------------------------------------------------

// The flag counts only for a unit the keyed emit plan (the context sibling) marks as a retry.
async function retryArgs(dir, scope, keys = ["same-head-retry"]) {
  await mkdir(path.join(dir, "tmp"), { recursive: true });
  await writeFile(path.join(dir, "tmp", "ctx.json"), "{}", "utf8");
  await writeFile(path.join(dir, "tmp", "ctx.emit-plan.json"), JSON.stringify({ units: [{ scope, workOrder: { roleTemplate: { keys } } }] }), "utf8");
  return ["--context-path", "tmp/ctx.json", "--same-head-retry"];
}

test("--same-head-retry refuses a unit that was not emitted as a retry, on a matching prefix hash, and names the join", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "a".repeat(64);
    assert.equal(runScript(["--scope", "coverage", "--prefix-hash", hash], { cwd: tmpDir }).status, 0);
    for (const [scope, keys] of [["coverage", ["angle:coverage"]], ["another-scope", ["same-head-retry"]]]) {
      const refused = runScript(["--scope", "coverage", "--prefix-hash", hash, ...(await retryArgs(tmpDir, scope, keys))], { cwd: tmpDir });
      assert.equal(refused.status, 1, refused.stderr);
      const output = JSON.parse(refused.stdout.trim());
      assert.equal(output.fresh, false);
      assert.match(output.reason, /was not emitted as a retry/);
      assert.ok(output.recovery.includes(`wait-for-gate-units.mjs --emit-plan ${path.join(await realpath(tmpDir), "tmp", "ctx.emit-plan.json")}\``), output.recovery);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry fails closed without --context-path, or with a missing or unreadable emit plan, naming the input", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    await writeFile(path.join(tmpDir, "tmp", "ctx.json"), "{}", "utf8");
    const run = (...extra) => runScript(["--scope", "coverage", "--prefix-hash", "a".repeat(64), "--same-head-retry", ...extra], { cwd: tmpDir });
    const expectRefusal = (result, reason, recovery) => {
      assert.equal(result.status, 1, result.stderr);
      const output = JSON.parse(result.stdout.trim());
      assert.equal(output.fresh, false);
      assert.match(output.reason, reason);
      assert.match(output.recovery, recovery);
    };
    // Without a readable plan there is no unit to join, so the recovery is an emission that needs none.
    const reEmit = /emit-fanout-dispatch\.mjs --repo <owner\/name> --pr <n> --gate <gate> --head-sha <sha> --pending`/;
    expectRefusal(run(), /requires --context-path/, /re-run this check with --context-path/);
    expectRefusal(run("--context-path", "tmp/ctx.json"), /no readable emit plan at "tmp\/ctx\.emit-plan\.json"/, reEmit);
    expectRefusal(run("--context-path", "tmp/ctx.json"), /no readable emit plan/, /--retry-crashed <unit>/);
    await writeFile(path.join(tmpDir, "tmp", "ctx.emit-plan.json"), "not json", "utf8");
    expectRefusal(run("--context-path", "tmp/ctx.json"), /no readable emit plan/, reEmit);
    assert.deepEqual((await readdir(path.join(tmpDir, "tmp"))).filter((name) => name.startsWith("checkpoint-context-sentinel")), []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry overwrites an existing sentinel when the prefix hash matches (PR-body-fix case)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "a".repeat(64);

    const first = runScript(["--scope", "findings-present", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout.trim()).fresh, true);

    // Plain re-entry (no flag) still fails closed — the escape hatch is opt-in only.
    const collision = runScript(["--scope", "findings-present", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(collision.status, 1, collision.stderr);
    assert.equal(JSON.parse(collision.stdout.trim()).fresh, false);

    const retry = runScript(
      ["--scope", "findings-present", "--prefix-hash", hash, ...(await retryArgs(tmpDir, "findings-present"))],
      { cwd: tmpDir },
    );
    assert.equal(retry.status, 0, retry.stderr);
    const retryOutput = JSON.parse(retry.stdout.trim());
    assert.equal(retryOutput.fresh, true);
    assert.equal(retryOutput.sentinelCreated, true);
    assert.equal(retryOutput.sameHeadRetry, true);
    assert.equal(retryOutput.prefixHash, hash);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry fails closed when the prefix hash does not match the existing sentinel's recorded hash", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const first = runScript(["--scope", "findings-present", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(first.status, 0, first.stderr);

    // A DIFFERENT hash means the context-builder actually rebuilt the briefing —
    // outside this narrow escape hatch's scope; still fail closed.
    const retry = runScript(
      ["--scope", "findings-present", "--prefix-hash", "b".repeat(64), ...(await retryArgs(tmpDir, "findings-present"))],
      { cwd: tmpDir },
    );
    assert.equal(retry.status, 1, retry.stderr);
    const output = JSON.parse(retry.stdout.trim());
    assert.equal(output.fresh, false);
    assert.ok(output.reason.includes("DIFFERENT prefix hash"), output.reason);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry fails closed when the existing sentinel recorded no prefix hash", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    // Existing sentinel with no prefixHash at all (predates GATE-EXEC-BRIEFING-PREFIX
    // enforcement). #1618 made a prefix hash mandatory on every CLI run, so a
    // hashless sentinel can no longer be CREATED via the tool — write it
    // directly to disk to simulate a legacy hashless sentinel (the --same-head-retry
    // refusal on a hashless sentinel is unchanged: never grandfathered in).
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    await writeFile(path.join(tmpDir, "tmp", "checkpoint-context-sentinel-findings-present.json"), JSON.stringify({ scope: "findings-present", createdAt: "legacy" }), "utf8");

    const retry = runScript(
      ["--scope", "findings-present", "--prefix-hash", "a".repeat(64), ...(await retryArgs(tmpDir, "findings-present"))],
      { cwd: tmpDir },
    );
    assert.equal(retry.status, 1, retry.stderr);
    const output = JSON.parse(retry.stdout.trim());
    assert.equal(output.fresh, false);
    assert.ok(output.reason.includes("no prefix hash"), output.reason);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry requires --prefix-hash or --prefix-file", async () => {
  const result = runScript(["--scope", "findings-present", "--same-head-retry"]);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes("same-head-retry"), result.stderr);
});

test("--same-head-retry on a first run (no existing sentinel) behaves like a normal fresh run", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const result = runScript(
      ["--scope", "findings-present", "--prefix-hash", "a".repeat(64), ...(await retryArgs(tmpDir, "findings-present"))],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.fresh, true);
    assert.equal(output.sentinelCreated, true);
    // The flag only changes behavior when a collision actually occurs; a plain
    // first run is unaffected.
    assert.equal("sameHeadRetry" in output, false, "the retry marker never leaks into a first-run output");
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Generalized same-head retry (--same-head-retry): the escape hatch covers ANY
// same-head re-run with unrebuilt briefing bytes — interrupted reviewer,
// harness crash, or the original PR-body-fix case.
// ---------------------------------------------------------------------------

test("--same-head-retry re-admits an interrupted reviewer when the prefix hash matches", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const git = makeGit(tmpDir);
  try {
    // Real gate reviews run at a head-keyed round; exercise that path, not the
    // scope-only git-unavailable fallback.
    git(["init", "-q"]);
    git(["config", "user.email", "t@t.dev"]);
    git(["config", "user.name", "t"]);
    await writeFile(path.join(tmpDir, "a.txt"), "1", "utf8");
    git(["add", "-A"]);
    git(["commit", "-qm", "c1"]);
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "c".repeat(64);

    // Reviewer runs the sentinel, then dies before writing its findings artifact.
    const first = runScript(["--scope", "interrupted-angle", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(first.status, 0, first.stderr);

    // The re-dispatched reviewer passes with the retry flag and the same hash.
    const retry = runScript(
      ["--scope", "interrupted-angle", "--prefix-hash", hash, ...(await retryArgs(tmpDir, "interrupted-angle"))],
      { cwd: tmpDir },
    );
    assert.equal(retry.status, 0, retry.stderr);
    const output = JSON.parse(retry.stdout.trim());
    assert.equal(output.fresh, true);
    assert.equal(output.sameHeadRetry, true);
    assert.equal(output.prefixHash, hash);
    assert.match(output.round ?? "", /^[0-9a-f]{40}$/, "the retry happened at the head-keyed round, not the scope-only fallback");
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("a crashed unit's stale sentinel passes with --same-head-retry and leaves a sibling unit's sentinel and artifact untouched; without the flag it still refuses (#3642)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const git = makeGit(tmpDir);
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "t@t.dev"]);
    git(["config", "user.name", "t"]);
    await writeFile(path.join(tmpDir, "a.txt"), "1", "utf8");
    git(["add", "-A"]);
    git(["commit", "-qm", "c1"]);
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "e".repeat(64);
    assert.equal(runScript(["--scope", "crashed-unit", "--prefix-hash", hash], { cwd: tmpDir }).status, 0);
    assert.equal(runScript(["--scope", "sibling-unit", "--prefix-hash", hash], { cwd: tmpDir }).status, 0);
    const files = (await readdir(path.join(tmpDir, "tmp"))).filter((name) => name.startsWith("checkpoint-context-sentinel-sibling-unit-"));
    assert.equal(files.length, 1);
    const siblingSentinel = path.join(tmpDir, "tmp", files[0]);
    const siblingArtifact = path.join(tmpDir, "tmp", "sibling-findings.json");
    await writeFile(siblingArtifact, "{\"verdict\":\"clean\"}\n", "utf8");
    const before = [await readFile(siblingSentinel, "utf8"), await readFile(siblingArtifact, "utf8")];

    const plain = runScript(["--scope", "crashed-unit", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(plain.status, 1, "a running unit keeps the sentinel refusal");
    assert.equal(JSON.parse(plain.stdout.trim()).fresh, false);

    const retry = runScript(["--scope", "crashed-unit", "--prefix-hash", hash, ...(await retryArgs(tmpDir, "crashed-unit"))], { cwd: tmpDir });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(JSON.parse(retry.stdout.trim()).sameHeadRetry, true);
    assert.deepEqual([await readFile(siblingSentinel, "utf8"), await readFile(siblingArtifact, "utf8")], before);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry fails closed on hash mismatch and on a hashless sentinel", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const git = makeGit(tmpDir);
  try {
    // Head-keyed round, same as the happy-path retry test.
    git(["init", "-q"]);
    git(["config", "user.email", "t@t.dev"]);
    git(["config", "user.name", "t"]);
    await writeFile(path.join(tmpDir, "a.txt"), "1", "utf8");
    git(["add", "-A"]);
    git(["commit", "-qm", "c1"]);
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "d".repeat(64);

    const first = runScript(["--scope", "mismatch-angle", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(first.status, 0, first.stderr);

    const mismatch = runScript(
      ["--scope", "mismatch-angle", "--prefix-hash", "e".repeat(64), ...(await retryArgs(tmpDir, "mismatch-angle"))],
      { cwd: tmpDir },
    );
    assert.equal(mismatch.status, 1);
    assert.match(JSON.parse(mismatch.stdout.trim()).reason, /DIFFERENT prefix hash/);

    // Hashless sentinel: #1618 made a prefix hash mandatory on every CLI run,
    // so a hashless sentinel can no longer be CREATED via the tool — simulate a
    // legacy/pre-enforcement hashless sentinel by writing it directly to disk,
    // then retry with one (the same-head-retry refusal on a hashless sentinel
    // is unchanged: a hashless sentinel is never grandfathered in).
    const sentinelPath = path.join(tmpDir, "tmp", `checkpoint-context-sentinel-hashless-angle-${git(["rev-parse", "HEAD"]).stdout.trim()}.json`);
    await writeFile(sentinelPath, JSON.stringify({ scope: "hashless-angle", createdAt: "legacy" }), "utf8");
    const retry = runScript(
      ["--scope", "hashless-angle", "--prefix-hash", hash, ...(await retryArgs(tmpDir, "hashless-angle"))],
      { cwd: tmpDir },
    );
    assert.equal(retry.status, 1);
    assert.match(JSON.parse(retry.stdout.trim()).reason, /recorded no prefix hash/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("--same-head-retry without a prefix hash is a usage error, and the removed --pr-body-fix-retry alias no longer selects the retry", async () => {
  const bare = runScript(["--scope", "findings-present", "--same-head-retry"]);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--same-head-retry requires/);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  const git = makeGit(tmpDir);
  try {
    // Head-keyed round, same as the other retry tests.
    git(["init", "-q"]);
    git(["config", "user.email", "t@t.dev"]);
    git(["config", "user.name", "t"]);
    await writeFile(path.join(tmpDir, "a.txt"), "1", "utf8");
    git(["add", "-A"]);
    git(["commit", "-qm", "c1"]);
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const hash = "f".repeat(64);
    const first = runScript(["--scope", "alias-angle", "--prefix-hash", hash], { cwd: tmpDir });
    assert.equal(first.status, 0, first.stderr);
    const viaAlias = runScript(
      ["--scope", "alias-angle", "--prefix-hash", hash, "--pr-body-fix-retry"],
      { cwd: tmpDir },
    );
    assert.equal(viaAlias.status, 2, viaAlias.stderr);
    assert.match(viaAlias.stderr, /Unknown argument: --pr-body-fix-retry/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context reports the validated repo root on fresh runs only", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-root-"));
  try {
    await mkdir(path.join(tmpDir, "tmp"), { recursive: true });
    const fresh = runScript(["--scope", "root-probe", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(fresh.status, 0, fresh.stderr);
    const output = JSON.parse(fresh.stdout.trim());
    // Without --context-path the reported root is simply the invocation cwd
    // (unvalidated) — still the path reviewers must feed `git -C <repoRoot>`
    // in cwd-resetting shells; the locality-guarded variant is exercised by
    // the --context-path tests above.
    assert.equal(output.repoRoot, await realpath(tmpDir));
    const refused = runScript(["--scope", "root-probe", "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(refused.status, 1);
    assert.equal(JSON.parse(refused.stdout.trim()).repoRoot, undefined);
    // The sanctioned same-head retry (matching prefix hash) is also a fresh
    // run and must carry the root too.
    const prefixPath = path.join(tmpDir, "prefix.txt");
    await writeFile(prefixPath, "invariant prefix bytes", "utf8");
    const seeded = runScript(["--scope", "retry-probe", "--prefix-file", prefixPath], { cwd: tmpDir });
    assert.equal(seeded.status, 0, seeded.stderr);
    const retried = runScript(["--scope", "retry-probe", "--prefix-file", prefixPath, ...(await retryArgs(tmpDir, "retry-probe"))], { cwd: tmpDir });
    assert.equal(retried.status, 0, retried.stderr);
    const retryOut = JSON.parse(retried.stdout.trim());
    assert.equal(retryOut.sameHeadRetry, true);
    assert.equal(retryOut.repoRoot, await realpath(tmpDir));
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

async function seedRequiredReads(tmpDir) {
  const ctxRelDir = "tmp/gate-context/owner-repo/pr-1";
  await mkdir(path.join(tmpDir, ctxRelDir), { recursive: true });
  const files = {
    evidence: [`${ctxRelDir}/draft_gate-abc1234.briefing-evidence.txt`, "## PR body\nevidence\n"],
    diff: [`${ctxRelDir}/draft_gate-abc1234.diff`, "diff --git a/x b/x\n"],
    validation: [`${ctxRelDir}/draft_gate-abc1234.validation.json`, "{\"allPassed\":true}\n"], // secret-scan:allow fixture artifact path (not a secret)
    "scoped-evidence": [`${ctxRelDir}/draft_gate-abc1234.briefing-docs-only.txt`, "## Docs-only slice\nvariant\n"], // secret-scan:allow fixture artifact path (not a secret)
  };
  const requiredReads = [];
  for (const [kind, [rel, text]] of Object.entries(files)) {
    await writeFile(path.join(tmpDir, rel), text, "utf8");
    requiredReads.push({ kind, path: rel, sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text), required: kind === "evidence" });
  }
  const ctxRelPath = `${ctxRelDir}/draft_gate-abc1234.json`; // secret-scan:allow fixture artifact path (not a secret)
  requiredReads.push({ kind: "context", path: ctxRelPath, required: false });
  await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify({ requiredReads }) + "\n", "utf8");
  return { ctxRelPath, files };
}

test("verify-fresh-review-context --context-path verifies every hashed required read before creating the sentinel", async () => {
  const cases = [
    ["tampered evidence", async (tmpDir, files) => writeFile(path.join(tmpDir, files.evidence[0]), "## PR body\nedited\n", "utf8"), /evidence/],
    ["deleted diff", async (tmpDir, files) => rm(path.join(tmpDir, files.diff[0])), /diff/],
    ["stale validation", async (tmpDir, files) => writeFile(path.join(tmpDir, files.validation[0]), "{\"allPassed\":false}\n", "utf8"), /validation/],
    ["tampered scoped variant", async (tmpDir, files) => writeFile(path.join(tmpDir, files["scoped-evidence"][0]), "## Docs-only slice\nedited\n", "utf8"), /scoped-evidence/],
  ];
  for (const [label, breakRead, namePattern] of cases) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
    try {
      const { ctxRelPath, files } = await seedRequiredReads(tmpDir);
      await breakRead(tmpDir, files);
      const result = runScript(["--scope", "draft-gate-coverage", "--context-path", ctxRelPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
      assert.equal(result.status, 1, `${label}: ${result.stderr}`);
      const output = JSON.parse(result.stdout.trim());
      assert.equal(output.fresh, false, label);
      assert.equal(output.sentinelCreated, false, label);
      assert.match(output.reason, /required read/, label);
      assert.match(output.reason, namePattern, label);
      assert.match(output.reason, /emit-reviewer-blocked\.mjs/, `${label}: the refusal tells the reviewer to block`);
      assert.match(output.reason, /omit --completed-angles/, label);
      const sentinels = (await readdir(path.join(tmpDir, "tmp"))).filter((n) => n.startsWith("checkpoint-context-sentinel"));
      assert.deepEqual(sentinels, [], `${label}: no sentinel on a bad required read`);

      // The blocked result the refusal names: with no completed angles, every
      // assigned angle gets a blocked artifact.
      const findingsDir = path.join(tmpDir, "findings");
      const blocked = spawnSync("node", [path.resolve("scripts/github/emit-reviewer-blocked.mts"), "--head-sha", "b".repeat(40), "--angles", "coverage,correctness",
        "--model-turns", "1", "--tool-calls", "1", "--findings-dir", findingsDir], { encoding: "utf8" });
      assert.equal(blocked.status, 0, blocked.stderr);
      for (const angle of ["coverage", "correctness"]) {
        const artifact = JSON.parse(await readFile(path.join(findingsDir, `${angle}.json`), "utf8"));
        assert.equal(artifact.verdict, "blocked");
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test("verify-fresh-review-context --context-path passes when every hashed required read matches", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    const { ctxRelPath } = await seedRequiredReads(tmpDir);
    const result = runScript(["--scope", "draft-gate-coverage", "--context-path", ctxRelPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()).fresh, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --context-path refuses an unparseable, a hashless required, or a malformed-hash read", async () => {
  const cases = [
    ["unparseable artifact", async (tmpDir, ctxRelPath) => writeFile(path.join(tmpDir, ctxRelPath), "{", "utf8"), /cannot be verified/],
    ["required read without sha256, missing on disk", async (tmpDir, ctxRelPath) => {
      const artifact = JSON.parse(await readFile(path.join(tmpDir, ctxRelPath), "utf8"));
      artifact.requiredReads.push({ kind: "prior-dispositions", path: "tmp/absent.json", required: true });
      await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify(artifact), "utf8");
    }, /required read prior-dispositions .*unreadable/],
    ["malformed sha256", async (tmpDir, ctxRelPath) => {
      const artifact = JSON.parse(await readFile(path.join(tmpDir, ctxRelPath), "utf8"));
      artifact.requiredReads[0].sha256 = "not-a-hash";
      await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify(artifact), "utf8");
    }, /required read evidence .*does not match/],
  ];
  for (const [label, breakArtifact, reasonPattern] of cases) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
    try {
      const { ctxRelPath } = await seedRequiredReads(tmpDir);
      await breakArtifact(tmpDir, ctxRelPath);
      const result = runScript(["--scope", "draft-gate-coverage", "--context-path", ctxRelPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
      assert.equal(result.status, 1, `${label}: ${result.stderr}`);
      const output = JSON.parse(result.stdout.trim());
      assert.equal(output.sentinelCreated, false, label);
      assert.match(output.reason, reasonPattern, label);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test("verify-fresh-review-context --context-path accepts a readable required read without sha256", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    const { ctxRelPath, files } = await seedRequiredReads(tmpDir);
    const artifact = JSON.parse(await readFile(path.join(tmpDir, ctxRelPath), "utf8"));
    artifact.requiredReads.push({ kind: "evidence", path: files.evidence[0], required: true });
    await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify(artifact), "utf8");
    const result = runScript(["--scope", "draft-gate-coverage", "--context-path", ctxRelPath, "--prefix-hash", "a".repeat(64)], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --prefix-file refuses a manifest and evidence file replaced together, since the prefix still binds the original hash", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    const { ctxRelPath, files } = await seedRequiredReads(tmpDir);
    const artifact = JSON.parse(await readFile(path.join(tmpDir, ctxRelPath), "utf8"));
    const prefixReads = artifact.requiredReads.filter((read) => read.kind !== "scoped-evidence");
    const prefixText = `# Prefix\n\n## Required reads\n\nIntro.\n\n${prefixReads.map((read) => renderRequiredReadLine(read, tmpDir)).join("\n")}\n`;
    await writeFile(path.join(tmpDir, "prefix.txt"), prefixText, "utf8");
    const args = ["--scope", "draft-gate-coverage", "--context-path", ctxRelPath, "--prefix-file", "prefix.txt"];

    const clean = runScript(args, { cwd: tmpDir });
    assert.equal(clean.status, 0, clean.stderr || clean.stdout);
    await rm(path.join(tmpDir, "tmp"), { recursive: true, force: true });
    await seedRequiredReads(tmpDir);

    const replaced = "## PR body\nreplaced evidence\n";
    await writeFile(path.join(tmpDir, files.evidence[0]), replaced, "utf8");
    const evidenceRead = artifact.requiredReads.find((read) => read.kind === "evidence");
    evidenceRead.sha256 = createHash("sha256").update(replaced).digest("hex");
    evidenceRead.bytes = Buffer.byteLength(replaced);
    await writeFile(path.join(tmpDir, ctxRelPath), JSON.stringify(artifact) + "\n", "utf8");

    const result = runScript(args, { cwd: tmpDir });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.sentinelCreated, false);
    assert.match(output.reason, /prefix-bound required read evidence .*does not match/);
    const sentinels = (await readdir(path.join(tmpDir, "tmp"))).filter((n) => n.startsWith("checkpoint-context-sentinel"));
    assert.deepEqual(sentinels, []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("verify-fresh-review-context --prefix-file refuses a hashless or malformed manifest line and accepts the writer's own lines", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-verify-fresh-"));
  try {
    const { ctxRelPath } = await seedRequiredReads(tmpDir);
    const artifact = JSON.parse(await readFile(path.join(tmpDir, ctxRelPath), "utf8"));
    const lines = artifact.requiredReads.map((read) => renderRequiredReadLine(read, tmpDir));
    const evidenceLine = lines[artifact.requiredReads.findIndex((read) => read.kind === "evidence")];
    const hashless = evidenceLine.replace(/ \(sha256 [^)]*\)$/, "");
    const cases = [
      ["writer lines incl. hashless context", lines, 0],
      ["writer lines plus an oversized diff part line", [...lines, "Oversized diff part: `/x/part-2.diff` (above the 40000-byte or 2000-line part cap)"], 0],
      ["no-reads marker", ["- (no required reads recorded)"], 0],
      ["hashless replacement", lines.map((line) => (line === evidenceLine ? hashless : line)), 1],
      ["malformed line", [...lines, evidenceLine.replace("(sha256 ", "(sha256:")], 1],
    ];
    for (const [label, manifest, status] of cases) {
      await rm(path.join(tmpDir, "tmp", "checkpoint-context-sentinel-draft-gate-coverage.json"), { force: true });
      await writeFile(path.join(tmpDir, "prefix.txt"), `# Prefix\n\n## Required reads\n\nIntro.\n\n${manifest.join("\n")}\n`, "utf8");
      const result = runScript(["--scope", "draft-gate-coverage", "--prefix-file", "prefix.txt"], { cwd: tmpDir });
      assert.equal(result.status, status, `${label}: ${result.stderr || result.stdout}`);
      if (status === 1) {
        const output = JSON.parse(result.stdout.trim());
        assert.equal(output.sentinelCreated, false, label);
        assert.match(output.reason, /does not match the required-read grammar/, label);
      }
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
