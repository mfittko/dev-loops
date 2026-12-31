import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync,mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

// Each command's answer for five states of the settings file: broken, doubled (a broken bare file
// beside a valid `.devloops.yaml`), empty, missing and invalid (parses, fails the file schema). A cell
// is the exit status, plus `R` when the output refuses the settings file, plus `g` when the command
// reached `gh`, which fails on every call.
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const SHA = "a".repeat(40);
const STATES = {
  broken: { ".devloops": "gates: [" },
  doubled: { ".devloops": "gates: [", ".devloops.yaml": "version: 1\n" },
  empty: { ".devloops": "" },
  missing: {},
  invalid: { ".devloops": "version: 1\nqueue:\n  statusColumns:\n    done: 5\n" },
};
// A refusal names the file and the repair.
const REFUSAL = /^(?=[\s\S]*\.devloops)(?=[\s\S]*Fix or remove)/u;
const PLAN = [
  "# Plan", "", "## Status", "Draft.", "", "## Objective", "Do the thing.", "", "## In scope", "- the slice", "",
  "## Explicit non-goals", "- no rewrite", "", "## Acceptance criteria", "", "- It works.", "", "## Definition of done", "", "- Tests pass.", "",
].join("\n");

const BOARD = ["--repo", "o/r", "--project", "1"];
const COMMANDS = [
  ["github/comment-issue", ["--repo", "o/r", "--issue", "1", "--body", "## 🔬 Grill / refinement results"]],
  ["github/create-issue", ["--repo", "o/r", "--title", "t", "--body", "b"]],
  // `--pr` needs no tracker from the settings, and they still refuse.
  ["loop/spec-context", ["--repo", "o/r", "--pr", "1", "--content-file", "content.md"]],
  // An inline round reads no setting for its verdict, and they still refuse before the ledger write.
  ["github/write-gate-findings-log", ["--repo", "o/r", "--pr", "1", "--gate", "draft_gate", "--head-sha", SHA, "--verdict", "clean", "--findings", "[]"]],
  ["loop/ui-review-drive", ["--repo-root", ".", "--app-url", "http://127.0.0.1:1", "--output-dir", "tmp/out"]],
  ["loop/visual-grill-capture", ["--repo-root", ".", "--app-url", "http://127.0.0.1:1", "--output-dir", "tmp/out", "--descriptor", "{\"name\":\"s\",\"steps\":[{\"action\":\"goto\",\"url\":\"http://127.0.0.1:1/\"}]}"]],
  ["loop/emit-worker-work-order", ["--role", "developer", "--harness", "claude", "--repo", "o/r", "--issue", "1", "--instruction-file", "instruction.json"]],
  // `--base` skips the default base, and the settings still refuse.
  ["loop/record-pre-pr-review", ["--scan", "--no-linked-issue", "--base", "origin/main"]],
  // `HEAD` needs a clean tree at that commit, so the harness commits the files for this row.
  ["loop/resolve-validation", ["--profile", "targeted", "--suite", "test", "--repo", "o/r", "--pr", "1", "--gate", "draft_gate", "--head-sha", "HEAD"]],
  ["loop/provision-worktree", ["--worktree-path", "tmp/wt", "--repo-root", "."]],
  ["loop/ensure-worktree", ["--repo-root", ".", "--slug", "y"]],
  ["loop/run-post-merge-actions", ["--repo-root", "."]],
  ["loop/detect-change-scope", []],
  ["loop/outer-loop", ["--repo", "o/r", "--pr", "1"]],
  ["loop/resolve-human-merge-only", []],
  ["loop/print-gates", []],
  // The apply path writes to the PR and reads no setting for it.
  ["github/offer-human-handoff", ["--repo", "o/r", "--pr", "1", "--assign", "alice"]],
  ["github/resolve-handoff-candidates", ["--repo", "o/r", "--pr", "1"]],
  ["github/resolve-tracker-local-spec", ["--repo", "o/r", "--issue", "1"]],
  ["github/post-gate-findings", ["--repo", "o/r", "--pr", "1", "--gate", "draft_gate", "--head-sha", SHA, "--findings", "[]"]],
  ["github/create-pr", ["--repo", "o/r", "--base", "main", "--head", "x", "--title", "t", "--body", "b"]],
  ["refine/promote-plan", ["--plan-file", "plan.md"]],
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
  ["projects/sync-item-status", ["--repo", "o/r", "--item", "1", "--to-column", "Done"]],
];

function answer(script, args, files, sub = ".") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "settings-answers-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (...argv) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...argv], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("remote", "add", "origin", dir);
    git("fetch", "-q", "origin");
    git("remote", "set-head", "origin", "main");
    git("checkout", "-q", "-b", "x");
    git("commit", "-q", "--allow-empty", "-m", "work");
    // Input files sit at the root and where the command runs, so a subdirectory run reaches the settings load.
    mkdirSync(path.join(dir, sub), { recursive: true });
    for (const base of [dir, path.join(dir, sub)]) {
      writeFileSync(path.join(base, "instruction.json"), JSON.stringify({ correction: "x" }));
      writeFileSync(path.join(base, "plan.md"), PLAN);
    }
    mkdirSync(path.join(dir, "bin"));
    const ghCalled = path.join(dir, "bin", "called");
    writeFileSync(path.join(dir, "bin", "gh"), `#!/bin/sh\n: > '${ghCalled}'\necho 'gh stub' >&2\nexit 1\n`);
    chmodSync(path.join(dir, "bin", "gh"), 0o755);
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    let argv = args;
    if (args.includes("HEAD")) {
      git("add", "-A");
      git("commit", "-q", "-m", "files");
      // The run writes runtime files under HOME, which is `dir`.
      writeFileSync(path.join(dir, ".git", "info", "exclude"), "*\n");
      const head = git("rev-parse", "HEAD").stdout.trim();
      argv = args.map((arg) => (arg === "HEAD" ? head : arg));
    }
    const run = spawnSync(process.execPath, [path.join(repoRoot, "scripts", `${script}.mts`), ...argv], {
      cwd: path.join(dir, sub),
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, PATH: `${path.join(dir, "bin")}${path.delimiter}${env.PATH}`, HOME: dir, GH_TOKEN: "", GITHUB_TOKEN: "" },
    });
    // The best-effort board sync refuses with exit 0 and a skip.
    const refused = (run.status !== 0 || run.stdout.includes('"skipped":true')) && REFUSAL.test(`${run.stdout}${run.stderr}`);
    return `${run.status}${refused ? "R" : ""}${existsSync(ghCalled) ? "g" : ""}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// broken, doubled, empty, missing, invalid. A repaired file answers as `missing` does: no settings refusal.
const EXPECTED = {
  "github/comment-issue": "1R 1R 1R 1g 1R",
  "github/create-issue": "1R 1R 1R 1 1R",
  "github/create-pr": "1R 1R 1R 1 1R",
  "github/offer-human-handoff": "1R 1R 1R 1g 1R",
  "github/post-gate-findings": "1R 1R 1R 0 1R",
  "github/write-gate-findings-log": "1R 1R 1R 0 1R",
  "github/resolve-handoff-candidates": "1R 1R 1R 0 1R",
  "github/resolve-tracker-local-spec": "1R 1R 1R 1g 1R",
  "loop/detect-change-scope": "1R 1R 1R 0 1R",
  // A schema error refuses after the issue read, so the `gh` stub answers first here.
  "loop/emit-worker-work-order": "1R 1R 1R 1g 1g",
  "loop/ensure-worktree": "1R 1R 1R 0 1R",
  "loop/outer-loop": "1R 1R 1R 1 1R",
  "loop/print-gates": "0 0 0 0 0",
  "loop/provision-worktree": "1R 1R 1R 0 1R",
  "loop/record-pre-pr-review": "1R 1R 1R 0 1R",
  "loop/resolve-human-merge-only": "0 0 0 0 0",
  // The checkout reader reads the `validation` block alone, so a schema error elsewhere passes it.
  "loop/resolve-validation": "1R 1R 1R 1g 1g",
  "loop/run-post-merge-actions": "1R 1R 1R 0 1R",
  "loop/spec-context": "1R 1R 1R 1g 1R",
  "loop/ui-review-drive": "1R 1R 1R 1 1R",
  "loop/visual-grill-capture": "1R 1R 1R 1 1R",
  "projects/add-queue-item": "2R 2R 2R 2g 2R",
  "projects/archive-done-items": "2R 2R 2R 2g 2R",
  "projects/ensure-queue-board": "2R 2R 2R 2g 2R",
  "projects/list-parked-unrefined-items": "2R 2R 2R 2g 2R",
  "projects/list-queue-items": "2R 2R 2R 2g 2R",
  "projects/move-queue-item": "2R 2R 2R 2g 2R",
  "projects/reconcile-queue": "2R 2R 2R 2g 2R",
  "projects/remove-queue-item": "2R 2R 2R 2g 2R",
  "projects/reorder-queue-item": "2R 2R 2R 2g 2R",
  "projects/resolve-active-board-item": "2R 2R 2R 2g 2R",
  "projects/sync-item-status": "0R 0R 0R 0 0R",
  "refine/promote-plan": "1R 1R 1R 1 1R",
};

test("each command's answer for a bad or missing settings file", () => {
  const actual = Object.fromEntries(COMMANDS.map(([script, args]) => [script, Object.values(STATES).map((files) => answer(script, args, files)).join(" ")]));
  assert.deepEqual(actual, EXPECTED);
}, 240_000);

test("each command without --repo-root refuses a broken root settings file from a subdirectory", () => {
  // A command that never refuses cannot show from here which file it read.
  const rows = COMMANDS.filter(([script, args]) => !args.includes("--repo-root") && EXPECTED[script].split(" ")[0].includes("R"));
  const actual = Object.fromEntries(rows.map(([script, args]) => [script, answer(script, args, STATES.broken, "sub")]));
  assert.deepEqual(actual, Object.fromEntries(rows.map(([script]) => [script, EXPECTED[script].split(" ")[0]])));
}, 240_000);
