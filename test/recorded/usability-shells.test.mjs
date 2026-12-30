// Present results of the runner-usability commands past their argument shell (issue 4622), recorded before the
// conversion. command-shells.json holds the shell calls; these calls reach the operation or the output step.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runGitFixture } from "../_helpers.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const HINT = "run with --help for usage";

const ROWS = [
  ["ask-second-refiner", ["--input-file", "absent.md"], 2, "", { ok: false, error: "--input-file is missing or unreadable: absent.md", recovery: "Write the questions to a file and pass it as --input-file <path>." }],
  ["ask-second-refiner", ["--input-file", "blank.md"], 2, "", { ok: false, error: "--input-file is blank: blank.md", recovery: "Write the questions to a file and pass it as --input-file <path>." }],
  ["run-second-model-review", ["--repo", "o/r", "--pr", "1", "--head-sha", "0".repeat(40), "--diff-file", "absent.diff", "--spec-file", "absent.md"], 2, "", { ok: false, error: "--diff-file is missing or unreadable: absent.diff", recovery: "Pass the diff read of this round's gate context, or rebuild it with write-gate-context.mjs --base." }],
  ["steer-loop", ["status", "--run-id", "r", "--fields", "ok"], 0, "true\n", ""],
  ["steer-loop", ["promote", "--run-id", "r", "--loop-state", "waiting_for_ci", "--jq", ".promotedCount"], 0, "0\n", ""],
  ["usability-judge", ["brief", "--run-dir", "absent"], 1, "", { ok: false, error: "cannot read JSON from <run>/absent/run-summary.json: ENOENT: no such file or directory, open '<run>/absent/run-summary.json'. Recovery: pass the runDir that brief printed as --run-dir", recovery: "pass the runDir that brief printed as --run-dir" }],
  ["usability-report", ["write", "--run-dir", "absent", "--persona", "a", "--input", "absent.json"], 1, "", { ok: false, error: "cannot read JSON from absent/run-summary.json: ENOENT: no such file or directory, open 'absent/run-summary.json'. Recovery: pass the runDir that brief printed as --run-dir", recovery: "pass the runDir that brief printed as --run-dir" }],
  ["usability-provision", ["--repo-root", ".", "--branch", "a..b"], 1, "", { ok: false, error: 'invalid branch name: "a..b"', hint: HINT }],
  ["visual-grill-capture", ["--repo-root", ".", "--app-url", "http://127.0.0.1:1", "--output-dir", "out", "--descriptor", "@../x"], 1, `${JSON.stringify({ ok: false, screenshotPath: null, statePath: null, stopReason: 'descriptor @<path> must not contain a ".." segment: ../x' })}\n`, ""],
];

test("the runner-usability commands give the recorded results past their argument shell", () => {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "usability-shells-")));
  try {
    runGitFixture(cwd, ["init", "--quiet", "--initial-branch=main"]);
    runGitFixture(cwd, ["-c", "user.name=record", "-c", "user.email=record@example.invalid", "commit", "--quiet", "--allow-empty", "--message=empty"]);
    runGitFixture(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    runGitFixture(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    writeFileSync(path.join(cwd, "blank.md"), "\n");
    const env = { PATH: process.env.PATH, HOME: cwd, NODE_ENV: "test" };
    for (const [name, args, code, stdout, stderr] of ROWS) {
      const run = spawnSync(process.execPath, [path.join(ROOT, "scripts/loop", `${name}.mts`), ...args], { cwd, env, encoding: "utf8", timeout: 30_000 });
      const scrub = (text) => text.replaceAll(cwd, "<run>");
      assert.deepEqual({ code: run.status, stdout: scrub(run.stdout), stderr: scrub(run.stderr) }, { code, stdout, stderr: stderr && `${JSON.stringify(stderr)}\n` }, `${name} ${args.join(" ")}`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
