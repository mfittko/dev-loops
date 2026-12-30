import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync,mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

// Each command's answer for four states of the settings file: broken, doubled (a broken bare file
// beside a valid `.devloops.yaml`), empty and missing. A cell is the exit status, plus `R` when the
// output refuses the settings file, plus `g` when the command reached `gh`, which fails on every call.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const SHA = "a".repeat(40);
const STATES = {
  broken: { ".devloops": "gates: [" },
  doubled: { ".devloops": "gates: [", ".devloops.yaml": "version: 1\n" },
  empty: { ".devloops": "" },
  missing: {},
};
// A refusal names the file and the repair.
const REFUSAL = /^(?=[\s\S]*\.devloops)(?=[\s\S]*Fix or remove)/u;

const BOARD = ["--repo", "o/r", "--project", "1"];
const COMMANDS = [
  ["github/comment-issue", ["--repo", "o/r", "--issue", "1", "--body", "## 🔬 Grill / refinement results"]],
  ["github/close-gate-findings", ["--ledger", "ledger.json"]],
  ["loop/spec-context", ["--repo", "o/r", "--issue", "1", "--content-file", "content.md"]],
  ["loop/ui-review-drive", ["--repo-root", ".", "--app-url", "http://127.0.0.1:1", "--output-dir", "tmp/out"]],
  ["loop/emit-worker-work-order", ["--role", "developer", "--harness", "claude", "--repo", "o/r", "--issue", "1", "--instruction-file", "instruction.json"]],
  ["loop/record-pre-pr-review", ["--scan", "--no-linked-issue"]],
  ["loop/provision-worktree", ["--worktree-path", "tmp/wt", "--repo-root", "."]],
  ["loop/ensure-worktree", ["--repo-root", ".", "--slug", "y"]],
  ["loop/run-post-merge-actions", ["--repo-root", "."]],
  ["loop/detect-change-scope", []],
  ["loop/outer-loop", ["--repo", "o/r", "--pr", "1"]],
  ["loop/resolve-human-merge-only", []],
  ["loop/print-gates", []],
  ["github/offer-human-handoff", ["--repo", "o/r", "--pr", "1"]],
  ["github/resolve-handoff-candidates", ["--repo", "o/r", "--pr", "1"]],
  ["github/resolve-tracker-local-spec", ["--repo", "o/r", "--issue", "1"]],
  ["github/post-gate-findings", ["--repo", "o/r", "--pr", "1", "--gate", "draft_gate", "--head-sha", SHA, "--findings", "[]"]],
  ["github/create-pr", ["--repo", "o/r", "--base", "main", "--head", "x", "--title", "t", "--body", "b"]],
  ["projects/add-queue-item", [...BOARD, "--item", "1"]],
  ["projects/move-queue-item", [...BOARD, "--item", "1", "--to-column", "Done"]],
  ["projects/reorder-queue-item", [...BOARD, "--item", "1"]],
  ["projects/remove-queue-item", [...BOARD, "--item", "1"]],
  ["projects/archive-done-items", BOARD],
  ["projects/ensure-queue-board", BOARD],
  ["projects/list-queue-items", BOARD],
  ["projects/list-parked-unrefined-items", BOARD],
  ["projects/resolve-active-board-item", BOARD],
  ["projects/reconcile-queue", BOARD],
];

function answer(script, args, files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "settings-answers-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (...argv) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...argv], { cwd: dir, env, timeout: 30_000 });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("remote", "add", "origin", dir);
    git("fetch", "-q", "origin");
    git("remote", "set-head", "origin", "main");
    git("checkout", "-q", "-b", "x");
    git("commit", "-q", "--allow-empty", "-m", "work");
    const ledger = { repo: "o/r", pr: 1, gate: "draft_gate", headSha: SHA, findings: [] };
    writeFileSync(path.join(dir, "ledger.json"), JSON.stringify(ledger));
    writeFileSync(path.join(dir, "instruction.json"), JSON.stringify({ commands: ["true"] }));
    mkdirSync(path.join(dir, "bin"));
    const ghCalled = path.join(dir, "bin", "called");
    writeFileSync(path.join(dir, "bin", "gh"), `#!/bin/sh\n: > '${ghCalled}'\necho 'gh stub' >&2\nexit 1\n`);
    chmodSync(path.join(dir, "bin", "gh"), 0o755);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    const run = spawnSync(process.execPath, [path.join(repoRoot, "scripts", `${script}.mts`), ...args], {
      cwd: dir,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, PATH: `${path.join(dir, "bin")}${path.delimiter}${env.PATH}`, HOME: dir, GH_TOKEN: "", GITHUB_TOKEN: "" },
    });
    return `${run.status}${run.status !== 0 && REFUSAL.test(`${run.stdout}${run.stderr}`) ? "R" : ""}${existsSync(ghCalled) ? "g" : ""}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// broken, doubled, empty, missing. A repaired file answers as `missing` does: no settings refusal.
const EXPECTED = {
  "github/close-gate-findings": "1 1 1 1",
  "github/comment-issue": "1R 1R 1R 1g",
  "github/create-pr": "1R 1R 1R 1",
  "github/offer-human-handoff": "1R 1R 1R 0",
  "github/post-gate-findings": "1R 1R 1R 0",
  "github/resolve-handoff-candidates": "1R 1R 1R 0",
  "github/resolve-tracker-local-spec": "1R 1R 1R 1g",
  "loop/detect-change-scope": "1R 1R 1R 0",
  "loop/emit-worker-work-order": "1R 1R 1R 1",
  "loop/ensure-worktree": "1R 1R 1R 0",
  "loop/outer-loop": "1R 1R 1R 1",
  "loop/print-gates": "0 0 0 0",
  "loop/provision-worktree": "1R 1R 1R 0",
  "loop/record-pre-pr-review": "1R 1R 1R 0",
  "loop/resolve-human-merge-only": "0 0 0 0",
  "loop/run-post-merge-actions": "1R 1R 1R 0",
  "loop/spec-context": "1R 1R 1R 1g",
  "loop/ui-review-drive": "1R 1R 1R 1",
  "projects/add-queue-item": "2R 2R 2R 2g",
  "projects/archive-done-items": "2R 2R 2R 2g",
  "projects/ensure-queue-board": "2R 2R 2R 2g",
  "projects/list-parked-unrefined-items": "2R 2R 2R 2g",
  "projects/list-queue-items": "2R 2R 2R 2g",
  "projects/move-queue-item": "2R 2R 2R 2g",
  "projects/reconcile-queue": "2R 2R 2R 2g",
  "projects/remove-queue-item": "2R 2R 2R 2g",
  "projects/reorder-queue-item": "2R 2R 2R 2g",
  "projects/resolve-active-board-item": "2R 2R 2R 2g",
};

test("each command's answer for a broken, doubled, empty and missing settings file", () => {
  const actual = Object.fromEntries(COMMANDS.map(([script, args]) => [script, Object.values(STATES).map((files) => answer(script, args, files)).join(" ")]));
  assert.deepEqual(actual, EXPECTED);
}, 240_000);
