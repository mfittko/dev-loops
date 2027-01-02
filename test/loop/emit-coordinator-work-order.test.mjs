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

// Supervision of a lane that Claude Code hands to Pi (ADR 4883). Every case sets the harness marker itself.
const EMITTER = path.resolve("scripts/loop/emit-coordinator-work-order.mjs");
const PULL = path.resolve("scripts/github/pull-work-order.mjs");
const HANDBACK = path.resolve("scripts/loop/validate-coordinator-handback.mjs");
const RECOVERY = "In a lane that Claude Code handed over, start no work and send one stop report to the orchestrator. In every other case, run the same command in a Claude Code session on this host and account.";

async function withLane(fn) {
  await withTempDir(async (dir) => {
    initGitFixture(dir, { branch: "main" });
    // A gh that fails on every call: the emitter must make no GitHub read.
    const gh = await writeGhStub(dir, [], { logCalls: true });
    const base = { ...gh.env };
    for (const key of Object.keys(base)) if (key === "CLAUDECODE" || key.startsWith("CODEX_") || key.startsWith("PI_")) delete base[key];
    const envs = { claude: { ...base, CLAUDECODE: "1" }, pi: { ...base, PI_CODING_AGENT: "true" }, codex: { ...base, CODEX_THREAD_ID: "thread" }, terminal: base };
    const tmp = path.join(dir, "tmp");
    const emit = async (runtime, harness, target = ["--issue", "42"]) => {
      const result = await runNodeHelper(EMITTER, ["--entry", "fresh", "--harness", harness, "--repo", "o/r", ...target], { cwd: dir, env: envs[runtime] });
      return { ...result, out: JSON.parse(result.stdout) };
    };
    const order = async (runtime, harness, target) => {
      const { code, out, stderr } = await emit(runtime, harness, target);
      assert.equal(code, 0, stderr);
      return { ...out, workOrder: JSON.parse(await readFile(out.planPath, "utf8")).workOrder };
    };
    const handedBack = async (execution, pr) => {
      const { recordCoordinatorHandback } = await import("../../scripts/loop/emit-coordinator-work-order.mjs");
      await recordCoordinatorHandback({ execution, tmpRoots: [tmp], packet: { pr, status: "gate_round_end", nextAction: "report_done" } });
    };
    await fn({ dir, tmp, envs, emit, order, handedBack, ghLog: gh.ghLogPath });
  });
}
const cap = (unit) => unit.workOrder.supervised?.routineBoundaryCap;
const snapshot = async (root) => {
  const names = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort();
  return Promise.all(names.map(async (name) => `${name}\n${await readFile(name, "utf8")}`));
};

test("4883 AC1: two orders for one pull request hold the caps 3 and 1", async () => {
  await withLane(async ({ order }) => {
    const first = await order("claude", "pi", ["--pr", "7"]);
    const second = await order("claude", "pi", ["--pr", "7"]);
    assert.deepEqual([cap(first), cap(second)], [3, 1]);
    assert.notEqual(second.workOrderDigest, first.workOrderDigest);
  });
});

test("4883 AC1: the pull request order that an issue hand-back names holds the cap 1", async () => {
  await withLane(async ({ order, handedBack }) => {
    const issue = await order("claude", "pi");
    await handedBack(issue.executionIdentity, 7);
    assert.equal(cap(await order("claude", "pi", ["--pr", "7"])), 1);
  });
});

test("4883 AC1: another harness and another runtime hold no mark", async () => {
  await withLane(async ({ order }) => {
    let issue = 0;
    for (const [runtime, harness] of [["claude", "claude"], ["claude", "codex"], ["pi", "pi"], ["codex", "pi"], ["codex", "codex"], ["terminal", "pi"]]) {
      issue += 1;
      const unit = await order(runtime, harness, ["--issue", String(issue)]);
      assert.equal(unit.workOrder.supervised, undefined, `${runtime} ${harness}`);
    }
  });
});

for (const [runtime, harness] of [["pi", "pi"], ["codex", "codex"], ["terminal", "claude"]]) {
  test(`4883 AC2: a ${runtime} runtime refuses a supervised unit before any write`, async () => {
    await withLane(async ({ tmp, emit, order, handedBack }) => {
      const issue = await order("claude", "pi");
      await handedBack(issue.executionIdentity, 7);
      const before = await snapshot(tmp);
      for (const target of [["--issue", "42"], ["--pr", "7"]]) {
        const refused = await emit(runtime, harness, target);
        assert.equal(refused.code, 1);
        assert.equal(refused.out.refusal, "supervised_lane");
        assert.equal(refused.out.recovery, RECOVERY);
      }
      assert.deepEqual(await snapshot(tmp), before);
    });
  });
}

test("4883 AC2: the issue of a supervised pull request order is refused through the hand-back join", async () => {
  await withLane(async ({ emit, order, handedBack }) => {
    const issue = await order("claude", "claude");
    await handedBack(issue.executionIdentity, 7);
    await order("claude", "pi", ["--pr", "7"]);
    assert.equal((await emit("pi", "pi")).out.refusal, "supervised_lane");
  });
});

test("4883 AC2: a replacement entry (--input) from Pi refuses a supervised unit before any write", async () => {
  await withLane(async ({ dir, tmp, envs, order }) => {
    await order("claude", "pi");
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    const before = await snapshot(tmp);
    const refused = await runNodeHelper(EMITTER, ["--input", input, "--repo", "o/r", "--harness", "pi", "--entry", "queue"], { cwd: dir, env: envs.pi });
    assert.equal(refused.code, 1, refused.stderr);
    const out = JSON.parse(refused.stdout);
    assert.deepEqual([out.refusal, out.recovery], ["supervised_lane", RECOVERY]);
    assert.deepEqual(await snapshot(tmp), before);
  });
});

test("4883 AC3: a supervised sibling issue that names the same pull request does not refuse the other issue", async () => {
  await withLane(async ({ order, handedBack }) => {
    const first = await order("claude", "claude");
    await handedBack(first.executionIdentity, 7);
    const sibling = await order("claude", "pi", ["--issue", "43"]);
    await handedBack(sibling.executionIdentity, 7);
    await order("pi", "pi");
  });
});

test("4883 AC3: another unit is never refused and the emitter makes no GitHub call", async () => {
  await withLane(async ({ order, ghLog }) => {
    await order("claude", "pi");
    for (const runtime of ["pi", "codex"]) {
      await order(runtime, runtime, ["--issue", "43"]);
      await order(runtime, runtime, ["--pr", "8"]);
    }
    assert.equal(await readFile(ghLog, "utf8"), "");
  });
});

test("4883 AC3: a newest order for claude ends the supervision", async () => {
  await withLane(async ({ order }) => {
    await order("claude", "pi");
    await order("claude", "claude");
    await order("pi", "pi");
  });
});

test("4883 AC3: an unreadable current.json counts as not supervised", async () => {
  await withLane(async ({ order }) => {
    const unit = await order("claude", "pi");
    await writeFile(path.join(path.dirname(path.dirname(unit.planPath)), "current.json"), "{");
    await order("pi", "pi");
  });
});

test("4883 AC3: without the hand-back record of its issue the pull request order is not joined", async () => {
  await withLane(async ({ order }) => {
    await order("claude", "pi");
    await order("pi", "pi", ["--pr", "7"]);
    assert.equal(cap(await order("claude", "pi", ["--pr", "9"])), 3);
  });
});

test("4883 AC3: a --ux-refine order from Pi is not refused by the supervision of its issue", async () => {
  await withLane(async ({ order }) => {
    await order("claude", "pi");
    await order("pi", "pi", ["--issue", "42", "--ux-refine"]);
  });
});

test("4883 AC4 AC6: the pulled order prints the supervised section and its hand-back uses the cap 1", async () => {
  await withLane(async ({ dir, envs, order }) => {
    const plain = await order("claude", "claude", ["--issue", "43"]);
    await order("claude", "pi");
    const unit = await order("claude", "pi");
    const pull = (id, ...role) => runNodeHelper(PULL, [...role, id], { cwd: dir, env: envs.pi });
    const templates = [];
    for (const { executionIdentity } of [unit, plain]) {
      assert.equal((await pull(executionIdentity)).code, 0);
      templates.push((await pull(executionIdentity, "--role", "coordinator")).stdout);
    }
    assert.equal(templates[0].includes("## Supervised lane"), true);
    assert.equal(templates[1].includes("## Supervised lane"), false);
    const packet = path.join(dir, "packet.json");
    for (const [count, refusal] of [[0, "routine_boundary"], [1, undefined]]) {
      await writeFile(packet, JSON.stringify({ pr: 7, head: "0".repeat(40), nextAction: "run_draft_gate", workerRunning: false, status: "gate_round_end", routineBoundaries: count }));
      const result = await runNodeHelper(HANDBACK, ["--packet", packet, "--execution", unit.executionIdentity], { cwd: dir, env: envs.pi });
      assert.equal(JSON.parse(result.stdout).refusal, refusal, result.stdout);
    }
  });
});

test("4883 AC4: without a verified order routine_boundary names no number, and a given --execution with no receipts refuses a count of 1 or 2", async () => {
  await withLane(async ({ dir, envs, order }) => {
    const unit = await order("claude", "pi");
    const packet = path.join(dir, "packet.json");
    const refusalAt = async (count, ...execution) => {
      await writeFile(packet, JSON.stringify({ pr: 7, head: "0".repeat(40), nextAction: "run_draft_gate", workerRunning: false, status: "gate_round_end", routineBoundaries: count }));
      const result = await runNodeHelper(HANDBACK, ["--packet", packet, ...execution], { cwd: dir, env: envs.pi });
      return JSON.parse(result.stdout);
    };
    // The order was never pulled, so both receipts are missing.
    const execution = ["--execution", unit.executionIdentity];
    const capName = /at supervised\.routineBoundaryCap of the work order, else 3 routine boundaries/;
    for (const count of [1, 2]) assert.equal((await refusalAt(count, ...execution)).refusal, "receipt_missing");
    for (const [count, args] of [[0, execution], [0, []], [1, []], [2, []]]) {
      const out = await refusalAt(count, ...args);
      assert.equal(out.refusal, "routine_boundary", `count ${count}`);
      assert.match(out.message, new RegExp(`crossed ${count} of supervised\\.routineBoundaryCap of the work order, else 3 routine boundaries`));
      assert.match(out.recovery, capName);
      assert.equal(/run this check again with --execution[^.]*\. [^.]*named none continues until 3 routine boundaries/.test(out.recovery), args.length === 0, out.recovery);
    }
    assert.equal((await refusalAt(3)).refusal, "execution_required");
  });
});
