import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { initGitFixture, runNode as runNodeHelper, withTempDir, writeGhStub } from "../_helpers.mjs";
import { buildReadyStart } from "../../scripts/loop/resolve-dev-loop-startup.mjs";

const runNode = (args) => runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), args);
const resolverOutput = {
  ok: true,
  bundle: {
    bundleKind: "resolved",
    activeArtifact: { kind: "issue", issue: 42, pr: null, branch: null, phase: null },
    selectedStrategy: "issue_intake",
    executionMode: "bounded_handoff",
    nextAction: "Normalize the issue, confirm scope",
    requiredReads: ["skills/docs/public-dev-loop-contract.md"],
    routeKind: "route",
    selectedGate: "issue_intake",
  },
};

test("C1 C19 emit-coordinator-work-order prints the envelope-derived order with no file allowlist", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "emit-coordinator-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    const result = await runNode(["--input", input, "--repo", "o/r"]);
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.workOrder.handoff.nextAction, resolverOutput.bundle.nextAction);
    assert.equal("allowedFiles" in out.workOrder, false);
    assert.match(out.workOrderDigest, /^sha256:[0-9a-f]{64}$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("3105 AC49: the coordinator order passes the bundle nextAction through, here the loop gate-coordination command", async () => {
  await withTempDir(async (tempDir) => {
    const git = (...args) => execFileSync("git", args, { cwd: tempDir, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("remote", "add", "origin", "git@github.com:mfittko/dev-loops.git");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "init");
    git("worktree", "add", "--quiet", "-b", "issue-3105", path.join(tempDir, "tmp", "worktrees", "issue-3105"));
    const prData = {
      number: 3239, url: "https://github.com/mfittko/dev-loops/pull/3239", headRefName: "issue-3105", headRefOid: git("rev-parse", "HEAD"),
      headRepository: { name: "dev-loops" }, headRepositoryOwner: { login: "mfittko" }, state: "OPEN", isDraft: false, mergedAt: null, closingIssuesReferences: [{ number: 3105 }], body: "",
    };
    const ghStub = await writeGhStub(tempDir, [{ assertArgs: ["pr", "view", "3239"], stdout: JSON.stringify(prData) }], { matchMode: "claims" });
    const readyStart = buildReadyStart({ repo: "mfittko/dev-loops", pr: 3239 });
    const bundle = { ...resolverOutput.bundle, activeArtifact: { kind: "pr", issue: 3105, pr: 3239, branch: "issue-3105", phase: null }, selectedStrategy: "external_pr_followup", nextAction: readyStart.nextAction };
    const input = path.join(tempDir, "startup.json");
    await writeFile(input, JSON.stringify({ ok: true, nextAction: readyStart.nextAction, readyStart, bundle }));
    const result = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "mfittko/dev-loops"], { cwd: tempDir, env: ghStub.env });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(JSON.parse(result.stdout).workOrder.handoff.nextAction, /loop gate-coordination --repo mfittko\/dev-loops --pr 3239/);
  }, { prefix: "emit-coordinator-ready-" });
});

test("emit-coordinator-work-order forwards the pr_not_open reason and detail when the PR closed after startup", async () => {
  await withTempDir(async (tempDir) => {
    const git = (...args) => execFileSync("git", args, { cwd: tempDir, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("remote", "add", "origin", "git@github.com:mfittko/dev-loops.git");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "init");
    git("worktree", "add", "--quiet", "-b", "issue-3105", path.join(tempDir, "tmp", "worktrees", "issue-3105"));
    const prData = {
      number: 3239, url: "https://github.com/mfittko/dev-loops/pull/3239", headRefName: "issue-3105", headRefOid: git("rev-parse", "HEAD"),
      headRepository: { name: "dev-loops" }, headRepositoryOwner: { login: "mfittko" }, state: "CLOSED", isDraft: false, mergedAt: null, closingIssuesReferences: [{ number: 3105 }], body: "",
    };
    const ghStub = await writeGhStub(tempDir, [{ assertArgs: ["pr", "view", "3239"], stdout: JSON.stringify(prData) }], { matchMode: "claims" });
    const readyStart = buildReadyStart({ repo: "mfittko/dev-loops", pr: 3239 });
    const bundle = { ...resolverOutput.bundle, activeArtifact: { kind: "pr", issue: 3105, pr: 3239, branch: "issue-3105", phase: null }, selectedStrategy: "external_pr_followup", nextAction: readyStart.nextAction };
    const input = path.join(tempDir, "startup.json");
    await writeFile(input, JSON.stringify({ ok: true, nextAction: readyStart.nextAction, readyStart, bundle }));
    const result = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "mfittko/dev-loops"], { cwd: tempDir, env: ghStub.env });
    assert.equal(result.code, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.refusal, "pr_not_open");
    assert.deepEqual(out.detail, { state: "closed" });
    assert.equal(out.recovery, "operator: reopen the PR or start a new target");
  }, { prefix: "emit-coordinator-closed-" });
});

test("C1 emit-coordinator-work-order rejects brief, overrides and payload flags", async () => {
  for (const flag of ["--brief", "--overrides", "--payload", "--summary-file"]) {
    const result = await runNode(["--input", "x.json", flag, "text"]);
    assert.notEqual(result.code, 0, flag);
    assert.equal(JSON.parse(result.stdout).ok, false, flag);
    assert.match(JSON.parse(result.stdout).error, /Unknown option/, flag);
  }
});

async function withInput(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "emit-coordinator-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    return await fn(input);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the dispatch prompt holds the root-form pull line with the checkout that holds the index entry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "emit-coordinator-root-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    initGitFixture(dir, { branch: "main" });
    const result = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "o/r", "--harness", "claude", "--entry", "queue", "--tmp-root", path.join(dir, "tmp")], { cwd: dir });
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.ok(out.dispatchPrompt.startsWith(`Run \`dev-loops-run --repo-root ${dir} scripts/github/pull-work-order.mjs ${out.executionIdentity}\``), out.dispatchPrompt);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C19 the documented resume form emits an order with no allowedFiles for claude, pi and codex", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "emit-coordinator-harness-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    initGitFixture(dir, { branch: "main" });
    for (const harness of ["claude", "pi", "codex"]) {
      const result = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "o/r", "--harness", harness, "--entry", "queue", "--tmp-root", path.join(dir, "tmp")], { cwd: dir });
      assert.equal(result.code, 0, `${harness}: ${result.stderr}`);
      assert.equal("allowedFiles" in JSON.parse(await readFile(JSON.parse(result.stdout).planPath, "utf8")).workOrder, false, harness);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pinned handoff read that changed after emission refuses the context pull and prints no context (A4, A5)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "emit-coordinator-pinned-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    initGitFixture(dir, { branch: "main" });
    const tmpRoot = path.join(dir, "tmp");
    const emitted = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "o/r", "--harness", "claude", "--entry", "queue", "--tmp-root", tmpRoot], { cwd: dir });
    assert.equal(emitted.code, 0, emitted.stderr);
    const out = JSON.parse(emitted.stdout);
    const pull = () => runNodeHelper(path.resolve("scripts/github/pull-work-order.mjs"), [out.executionIdentity, "--tmp-root", tmpRoot], { cwd: dir });
    const first = await pull();
    assert.equal(first.code, 0, first.stderr);
    assert.ok(first.stdout.includes("public-dev-loop-contract.md"), "the unchanged read prints in the context");
    // The file under the toolchain root changed: model it as a pin that no longer matches the bytes.
    const plan = JSON.parse(await readFile(out.planPath, "utf8"));
    plan.workOrder.handoff.requiredReads[0].sha256 = "0".repeat(64);
    await writeFile(out.planPath, JSON.stringify(plan));
    const second = await pull();
    assert.equal(second.code, 1);
    assert.match(`${second.stdout}${second.stderr}`, /pinned read skills\/docs\/public-dev-loop-contract\.md no longer matches/);
    assert.equal(second.stdout.includes("## Work order"), false, "no context prints");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pinned handoff read that changed after both pulls leaves the hand-back accepted (A8)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "emit-coordinator-accept-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    initGitFixture(dir, { branch: "main" });
    const tmpRoot = path.join(dir, "tmp");
    const emitted = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "o/r", "--harness", "claude", "--entry", "queue", "--tmp-root", tmpRoot], { cwd: dir });
    assert.equal(emitted.code, 0, emitted.stderr);
    const out = JSON.parse(emitted.stdout);
    const pull = (...role) => runNodeHelper(path.resolve("scripts/github/pull-work-order.mjs"), [...role, out.executionIdentity, "--tmp-root", tmpRoot], { cwd: dir });
    assert.equal((await pull()).code, 0);
    assert.equal((await pull("--role", "coordinator")).code, 0);
    const plan = JSON.parse(await readFile(out.planPath, "utf8"));
    plan.workOrder.handoff.requiredReads[0].sha256 = "0".repeat(64);
    await writeFile(out.planPath, JSON.stringify(plan));
    await import("../../scripts/loop/emit-coordinator-work-order.mjs");
    const { verifyExecutionReceipts } = await import("../../scripts/github/_work-order-protocol.mjs");
    const check = await verifyExecutionReceipts({ execution: out.executionIdentity, cwd: dir, tmpRoots: [tmpRoot], receiptTmpRoot: tmpRoot, role: "coordinator" });
    assert.equal(check.ok, true, JSON.stringify(check));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C1 --fields workOrderDigest prints only the digest", async () => {
  await withInput(async (input) => {
    const result = await runNode(["--input", input, "--repo", "o/r", "--fields", "workOrderDigest"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout.trim(), /^sha256:[0-9a-f]{64}$/);
  });
});

test("C19 the removed --allowed-file flag exits 1 as an unknown option", async () => {
  await withInput(async (input) => {
    const silent = await runNode(["--input", input, "--repo", "o/r", "--allowed-file", "src/a.mjs", "--silent"]);
    assert.equal(silent.code, 1);
    assert.equal(silent.stdout, "");
    const loud = await runNode(["--input", input, "--repo", "o/r", "--allowed-file", "src/a.mjs"]);
    assert.equal(loud.code, 1);
    const error = JSON.parse(loud.stdout);
    assert.equal(error.ok, false);
    assert.match(error.error, /Unknown option '--allowed-file'/);
  });
});

test("C1 failures are silent under --silent and ignore --fields", async () => {
  await withInput(async (input) => {
    const missing = await runNode(["--repo", "o/r", "--silent"]);
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout, "");
    const refused = await runNode(["--repo", "o/r", "--fields", "workOrderDigest"]);
    assert.equal(refused.code, 1);
    assert.equal(JSON.parse(refused.stdout).ok, false);
    const silentRefused = await runNode(["--repo", "o/r", "--silent"]);
    assert.equal(silentRefused.code, 1);
    assert.equal(silentRefused.stdout, "");
    const unknownFlag = await runNode(["--bogus", "x", "--silent"]);
    assert.equal(unknownFlag.code, 1);
    assert.equal(unknownFlag.stdout, "");
    const unknownFlagShort = await runNode(["--bogus", "x", "-s"]);
    assert.equal(unknownFlagShort.code, 1);
    assert.equal(unknownFlagShort.stdout, "");
    for (const args of [["--input", "--silent"], ["--input", "-s"], ["--repo", "--silent", "--input", input], ["--silent", "--", "--input"]]) {
      const malformed = await runNode(args);
      assert.equal(malformed.code, 1, args.join(" "));
      assert.equal(malformed.stdout, "", args.join(" "));
    }
    const afterTerminator = await runNode(["--bogus", "--", "--silent"]);
    assert.equal(afterTerminator.code, 1);
    assert.equal(JSON.parse(afterTerminator.stdout).ok, false);
  });
});

test("a missing --input emits ok:false JSON on stdout and exits 1", async () => {
  const result = await runNode([]);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).ok, false);
});

test("coordinator help names Codex and malformed paired arguments retain failure JSON", async () => {
  const help = (await runNode(["--help"])).stdout;
  assert.match(help, /claude\|pi\|codex/);
  assert.match(help, /startup\.lightweightKey/);
  for (const args of [["--harness", "codex"], ["--entry", "direct"], ["--harness", "codex", "--entry", "bad"]]) {
    const result = await runNode(["--input", "missing.json", ...args]);
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stdout).error, /go together|entry must/);
  }
});
