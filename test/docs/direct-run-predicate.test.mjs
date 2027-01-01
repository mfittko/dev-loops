import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { isDirectCliRun } from "../../scripts/lib/direct-run.mts";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { withTempDir } from "../_helpers.mjs";

// The release-workflow scripts (release.yml / npm-publish.yml, before `npm ci`)
// and the Claude asset generator all gate main() on this ONE node:-builtins-only
// predicate. A logic regression here would silently skip a release/publish
// main() (the #1886/#1901 incident class), and those callers import main()
// directly, so they never exercise the gate — hence this focused check.

test("isDirectCliRun is true when argv1 resolves to the module path (symlink-safe)", () => {
  assert.equal(isDirectCliRun(import.meta.url, fileURLToPath(import.meta.url)), true);
});

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
// Each call prints its usage text or a refusal without a network or repository write.
const ENTRY_SCRIPTS = [
  ...["check-refusal-recovery", "outer-loop", "print-gates", "detect-tracker-pr-state"].map((n) => `scripts/loop/${n}.mjs`),
  ...["fetch-head-declared-keys", "report-head-declared-keys"].map((n) => `scripts/github/${n}.mjs`),
  ...["post-gate-verdict-fallback", "dev-mode-context", "init-phase", "log-bash-exit-1", "phase-files", "render-template"].map((n) => `skills/dev-loop/scripts/${n}.mjs`),
];

for (const script of ENTRY_SCRIPTS) {
  test(`${script} gives the same result through a symlinked directory`, async () => {
    await withTempDir(async (dir) => {
      const link = path.join(dir, "checkout");
      symlinkSync(REPO_ROOT, link);
      // Node resolves the module path and leaves argv[1] unresolved, so the check runs under node.
      const run = (file) => spawnSync("node", [file, "--help"], { cwd: dir, encoding: "utf8", timeout: 30_000 });
      const real = run(resolveScriptPath(script, REPO_ROOT));
      const linked = run(resolveScriptPath(script, link));
      assert.notEqual(real.stdout + real.stderr, "");
      assert.deepEqual([linked.status, linked.stdout, linked.stderr], [real.status, real.stdout, real.stderr]);
    });
  });
}

test("isDirectCliRun is false when argv1 is empty (imported, not run)", () => {
  assert.equal(isDirectCliRun(import.meta.url, ""), false);
});

test("isDirectCliRun fails safe (false) when a path cannot be realpath-resolved", () => {
  assert.equal(isDirectCliRun(import.meta.url, "/no/such/path/xyz.mjs"), false);
});
