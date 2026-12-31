import assert from "node:assert/strict";
import { afterAll as after, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseUsabilityProvisionCliArgs, provisionUsabilityTester, runCli } from "../../scripts/loop/usability-provision.mts";
import { runCli as teardownCli } from "../../scripts/loop/ui-review-teardown.mts";
import { probe } from "../../scripts/loop/ui-review-provision.mts";
import { initGitFixture, runGitFixture } from "../_helpers.mjs";

const tempRoots = [];
const pids = [];
function killApps() {
  for (const pid of pids.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch (err) { if (err.code !== "ESRCH") throw err; }
  }
}
after(() => {
  killApps();
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});
const sink = () => ({ text: "", write(chunk) { this.text += chunk; } });

const freePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

// A primary checkout with an origin that carries a branch `feature/x` and the PR ref 7.
async function fixture({ rowTeardown = "    rowTeardown:\n      withWorktree: true\n" } = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "usab-prov-")));
  tempRoots.push(base);
  const origin = path.join(base, "origin.git");
  const root = path.join(base, "primary");
  runGitFixture(base, ["init", "--bare", "-b", "main", origin]);
  runGitFixture(base, ["init", "-b", "main", root]);
  initGitFixture(root);
  const port = await freePort();
  writeFileSync(path.join(root, ".gitignore"), "tmp/\ndata.txt\nnode_modules/\n");
  writeFileSync(path.join(root, "app.cjs"), `require("fs").writeFileSync("data.txt", process.cwd());\nrequire("http").createServer((q, s) => s.end("ok")).listen(${port}, "127.0.0.1");\n`);
  writeFileSync(path.join(root, ".devloops"), `version: 1\nuiReview:\n  run:\n    command: node app.cjs\n    readyUrl: http://127.0.0.1:${port}/\n    readyIntervalMs: 100\n${rowTeardown}`);
  runGitFixture(root, ["add", "-A"]);
  runGitFixture(root, ["commit", "-m", "chore: fixture"]);
  runGitFixture(root, ["remote", "add", "origin", origin]);
  runGitFixture(root, ["push", "origin", "main"]);
  runGitFixture(root, ["checkout", "-b", "feature/x"]);
  writeFileSync(path.join(root, "feature.txt"), "x\n");
  runGitFixture(root, ["add", "-A"]);
  runGitFixture(root, ["commit", "-m", "feat: x"]);
  runGitFixture(root, ["push", "origin", "feature/x", "feature/x:refs/pull/7/head"]);
  const head = runGitFixture(root, ["rev-parse", "HEAD"]).trim();
  runGitFixture(root, ["checkout", "main"]);
  return { base, root, head };
}

test("parse: exactly one of --pr and --branch", () => {
  assert.equal(parseUsabilityProvisionCliArgs(["--repo-root", "/r", "--pr", "7"]).pr, 7);
  assert.equal(parseUsabilityProvisionCliArgs(["--repo-root", "/r", "--branch", "a/b"]).branch, "a/b");
  for (const argv of [["--pr", "7"], ["--repo-root", "/r"], ["--repo-root", "/r", "--pr", "7", "--branch", "a"], ["--repo-root", "/r", "--pr", "0"], ["--repo-root", "/r", "--pr", "7", "extra"]]) {
    assert.throws(() => parseUsabilityProvisionCliArgs(argv), /--|Unknown/u, argv.join(" "));
  }
});

test("each tester gets its own worktree and data for a branch and a PR head, and teardown removes it", async () => {
  const { base, root, head } = await fixture();
  const results = [];
  for (const target of [{ branch: "origin/feature/x" }, { pr: 7 }, { branch: "feature/x" }]) {
    const result = await provisionUsabilityTester({ repoRoot: root, ...target });
    assert.equal(result.ok, true, result.stopReason);
    pids.push(result.boot.pid);
    assert.equal(result.headSha, head);
    assert.equal(readFileSync(path.join(result.worktreePath, "data.txt"), "utf8"), result.worktreePath);
    results.push(result);
    assert.equal(result.pr, target.pr ?? null);
    killApps(); // one app instance at a time
    for (let tries = 0; await probe(result.boot.readyUrl); tries += 1) {
      assert.ok(tries < 100, `the killed app still answers at ${result.boot.readyUrl}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert.equal(new Set(results.map((r) => r.worktreePath)).size, 3);
  assert.equal(runGitFixture(root, ["branch", "--list", "usability-*"]).trim(), "");
  assert.equal(runGitFixture(root, ["for-each-ref", "refs/dev-loops/usability"]).trim(), "");

  const file = path.join(base, "provision.json");
  writeFileSync(file, JSON.stringify({ ...results[0], boot: {} }));
  await teardownCli(["--repo-root", root, "--provision-result", file, "--confirm", "--silent"], { stdout: sink(), stderr: sink() });
  assert.equal(existsSync(results[0].worktreePath), false);
  assert.equal(existsSync(results[1].worktreePath), true);
});

test("a recipe without rowTeardown.withWorktree is refused before the app boots, with a recovery", async () => {
  for (const rowTeardown of ["", "    rowTeardown:\n      deleteCommand: 'true'\n"]) {
    const { root } = await fixture({ rowTeardown });
    const stdout = sink();
    await runCli(["--repo-root", root, "--branch", "feature/x"], { stdout, stderr: sink() });
    process.exitCode = 0;
    const result = JSON.parse(stdout.text);
    assert.equal(result.ok, false);
    assert.equal(result.findings[0].kind, "shared-tester-data");
    assert.match(result.recovery, /withWorktree: true.*ui-review-teardown .*--provision-result .*--confirm/u);
    if (rowTeardown.includes("deleteCommand")) assert.match(result.recovery, /replaces rowTeardown\.deleteCommand.*only one of the two keys/u);
    assert.equal(result.boot, undefined);
    assert.equal(existsSync(path.join(result.worktreePath, "data.txt")), false);
  }
});

test("an inherited GIT_DIR of the primary checkout leaves its HEAD attached", async () => {
  const { root, head } = await fixture();
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(root, ".git");
  let result;
  try {
    result = await provisionUsabilityTester({ repoRoot: root, branch: "feature/x" });
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
  if (result.boot?.pid) pids.push(result.boot.pid);
  assert.equal(runGitFixture(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main");
  assert.equal(result.ok, true, result.stopReason);
  assert.equal(result.headSha, head);
  killApps();
});

test("a failed pin leaves no temporary local branch and no mirror ref", async () => {
  const { root } = await fixture();
  runGitFixture(root, ["checkout", "-b", "feature/broken", "feature/x"]);
  writeFileSync(path.join(root, ".gitattributes"), "feature.txt filter=boom\n");
  runGitFixture(root, ["add", "-A"]);
  runGitFixture(root, ["commit", "-m", "feat: broken"]);
  runGitFixture(root, ["push", "origin", "feature/broken"]);
  runGitFixture(root, ["checkout", "main"]);
  // The fetch succeeds and the checkout of the fetched mirror then fails.
  runGitFixture(root, ["config", "filter.boom.smudge", "false"]);
  runGitFixture(root, ["config", "filter.boom.required", "true"]);
  for (const target of [{ branch: "feature/broken" }, { pr: 99 }]) {
    const result = await provisionUsabilityTester({ repoRoot: root, ...target });
    assert.equal(result.findings[0].kind, "pr-head-unpinned", JSON.stringify(target));
  }
  assert.equal(runGitFixture(root, ["branch", "--list", "usability-*"]).trim(), "");
  assert.equal(runGitFixture(root, ["for-each-ref", "refs/dev-loops/usability"]).trim(), "");
});

test("a broken .devloops on the target branch names a push, teardown and a fresh provision as the recovery", async () => {
  const { root } = await fixture();
  runGitFixture(root, ["checkout", "feature/x"]);
  writeFileSync(path.join(root, ".devloops"), "gates: [");
  runGitFixture(root, ["commit", "-am", "chore: break settings"]);
  runGitFixture(root, ["push", "origin", "feature/x"]);
  runGitFixture(root, ["checkout", "main"]);
  const result = await provisionUsabilityTester({ repoRoot: root, branch: "feature/x" });
  assert.equal(result.findings[0].kind, "run-recipe-unreadable", result.stopReason);
  assert.equal(result.findings[0].recovery, result.recovery);
  assert.match(result.recovery, /target branch, commit and push it.*ui-review-teardown .*--provision-result .*--confirm.*run provision again/u);
  assert.ok(result.findings[0].message.endsWith(result.recovery));
  assert.doesNotMatch(result.findings[0].message, /run the command again/u);
});

test("a failed dependency install names teardown and a fresh provision as the recovery", async () => {
  const { root } = await fixture();
  const result = await provisionUsabilityTester({ repoRoot: root, branch: "feature/x" }, {
    detectDepDelta: async () => ({ changed: true, detail: "lock differs" }),
    installDeps: async () => ({ ok: false, detail: "boom" }),
  });
  assert.equal(result.findings[0].recovery, result.recovery);
  assert.match(result.recovery, /target branch.*ui-review-teardown --repo-root .*--provision-result .*--confirm.*CI=true/u);
  assert.doesNotMatch(result.recovery, /node_modules so that/u);
});

test("a busy readyUrl keeps the core recovery and adds the teardown of this run's worktree", async () => {
  const { root } = await fixture();
  const result = await provisionUsabilityTester({ repoRoot: root, branch: "feature/x" }, { probe: async () => true });
  assert.equal(result.findings[0].kind, "ready-url-in-use");
  assert.equal(result.findings[0].recovery, result.recovery);
  assert.match(result.recovery, /earlier boot pid.*stop the process that serves .*this run's worktree.*ui-review-teardown --repo-root .*--provision-result .*--confirm/u);
});

test("a branch that origin does not have, or an invalid name, is refused before a worktree exists", async () => {
  const { root } = await fixture();
  await assert.rejects(provisionUsabilityTester({ repoRoot: root, branch: "nope" }), /not on origin.*push/u);
  for (const branch of ["-x", "a..b", "a b", "@{-1}", ""]) {
    await assert.rejects(provisionUsabilityTester({ repoRoot: root, branch }), /branch/u, branch);
  }
  await assert.rejects(provisionUsabilityTester({ repoRoot: root, pr: 7, branch: "feature/x" }), /exactly one/u);
  assert.equal(existsSync(path.join(root, "tmp", "worktrees")), false);
});
