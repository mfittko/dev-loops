// STOP-HUMAN-MERGE-001 wiring contract (#1622): the Claude Bash-gate hook defers the
// `autonomy.humanMergeOnly` resolution to scripts/loop/resolve-human-merge-only.mjs (the hook
// bundle cannot import @dev-loops/core), then fails closed on a `"true\n"` stdout. The hook always
// runs the script with cwd = repoRoot, so this test locks the script's output against a fixture
// repository config it reads — a regression in the config->script->parse->decideBashGate chain
// (the only enforcement path for the actor-independent human-merge invariant) is caught here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { addLocalOrigin, initGitFixture, runGitFixture, withTempDir } from "../_helpers.mjs";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptPath = path.join(repoRoot, "scripts", "loop", "resolve-human-merge-only.mts");

for (const humanMergeOnly of [true, false]) {
  test(`resolve-human-merge-only prints exactly what the fixture config's resolveHumanMergeOnly resolves (humanMergeOnly: ${humanMergeOnly})`, async () => {
    await withTempDir(async (fixture) => {
      // The autonomy block is read from the default branch, so commit it and give the fixture a local origin.
      await writeFile(path.join(fixture, ".devloops"), `version: 1\nautonomy:\n  humanMergeOnly: ${humanMergeOnly}\n`);
      initGitFixture(fixture, { commit: null });
      runGitFixture(fixture, ["add", ".devloops"]);
      runGitFixture(fixture, ["commit", "-q", "-m", "config"]);
      addLocalOrigin(fixture);
      const r = spawnSync((Bun.which("node") ?? "node"), [scriptPath], { cwd: fixture, encoding: "utf8", env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } });
      assert.equal(r.status, 0, r.stderr);
      // the script must emit a single-line binary contract the hook compares with === "true"
      assert.match(r.stdout.trim(), /^(true|false)$/);
      assert.equal(r.stdout.trim(), String(humanMergeOnly));
      // A subdirectory run reads the root file; the shipped default alone would print `true`.
      await mkdir(path.join(fixture, "sub"));
      const fromSub = spawnSync((Bun.which("node") ?? "node"), [scriptPath], { cwd: path.join(fixture, "sub"), encoding: "utf8", timeout: 30_000, env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } });
      assert.equal(fromSub.stdout.trim(), String(humanMergeOnly), fromSub.stderr);
      // and the hook-decisions gate must agree: a raw `gh pr merge` in the target repo is ALWAYS
      // denied (raw merges are forbidden — route through the wrapper). Under humanMergeOnly it is
      // refused actor-independently with STOP-HUMAN-MERGE-001; otherwise with the forbidden/wrapper
      // reason.
      const { decideBashGate } = await import("../../packages/core/src/claude/hook-decisions.mjs");
      const d = decideBashGate({
        command: "gh pr merge 1 --squash",
        repoSlug: "mfittko/dev-loops",
        inManagedContext: true,
        managedRepoSlug: "mfittko/dev-loops",
        gatePassed: true,
        agentType: null,
        humanMergeOnly: r.stdout.trim() === "true",
      });
      assert.equal(d.decision, "deny");
      if (humanMergeOnly) assert.match(d.reason, /STOP-HUMAN-MERGE-001/);
      else assert.match(d.reason, /gh pr merge is forbidden/);
    });
  });
}

test("resolve-human-merge-only prints true when the load has errors, over a lower layer that sets false", async () => {
  await withTempDir(async (fixture) => {
    await mkdir(path.join(fixture, ".pi", "dev-loop"), { recursive: true });
    await writeFile(path.join(fixture, ".pi", "dev-loop", "defaults.yaml"), "version: 1\nautonomy:\n  humanMergeOnly: false\n");
    await writeFile(path.join(fixture, ".devloops"), "autonomy: [");
    const r = spawnSync((Bun.which("node") ?? "node"), [scriptPath], { cwd: fixture, encoding: "utf8", timeout: 30_000, env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "true\n");
  });
});
