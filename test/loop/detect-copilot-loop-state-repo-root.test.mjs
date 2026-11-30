import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { initGitFixture, runNode, runIdFreeEnv } from "../_helpers.mjs";

const scriptPath = path.resolve("scripts/loop/detect-copilot-loop-state.mjs");

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
}

// #1019: .devloops (and thus maxCopilotRounds) must resolve from the checkout's
// git-toplevel, not the ambient cwd. The real script, run from a subdirectory,
// must pick up the non-default cap at the repo root.
test("detect-copilot-loop-state resolves maxCopilotRounds from the repo root when run from a subdirectory (#1019)", async () => {
  const repo = await realpath(await mkdtemp(path.join(os.tmpdir(), "dev-loops-1019-")));
  try {
    initGitFixture(repo, { commit: null });
    // Non-default maxCopilotRounds (built-in default is 5).
    await writeFile(path.join(repo, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 2\n", "utf8");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init"]);

    const sub = path.join(repo, "packages", "x");
    await mkdir(sub, { recursive: true });
    const snapshotPath = path.join(repo, "snapshot.json");
    await writeFile(snapshotPath, JSON.stringify({
      prExists: true,
      prNumber: 17,
      copilotReviewPresent: true,
      copilotReviewRoundCount: 2,
      unresolvedThreadCount: 1,
      ciStatus: "success",
    }), "utf8");

    const result = await runNode(scriptPath, ["--input", snapshotPath], { cwd: sub, env: runIdFreeEnv() });

    assert.equal(result.code, 0, result.stderr);
    // Cap 2 at the repo root: two rounds is the cap. With the built-in default (5) the state would not be capped.
    assert.equal(JSON.parse(result.stdout).state, "round_cap_reached");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
