import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { refreshPrBase, runCli } from "../../scripts/loop/refresh-pr-base.mts";
import { FAKE_GITHUB_ENV, installGhBridge, removeGhBridge } from "../_github-fake.mjs";
import { normalizeWorkerInstruction } from "../../scripts/loop/_operator-focus.mts";

const PRE = "a".repeat(40);
const MERGED = "b".repeat(40);
const BRANCH = "issue-7";
const ARGS = ["--repo", "o/r", "--pr", "7"];
const GATE = { currentHeadClean: true, headSha: MERGED, verdict: "clean" };
const RERUN = "run the script again";
const REPEAT = "run the script again; when the same refusal repeats, dispatch a coordinator";
const LOCAL = "dispatch a coordinator for the lane; its base refresh handles the local state";

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "boom") => ({ code: 1, stdout: "", stderr });
const VIEW = { headRefOid: PRE, headRefName: BRANCH, baseRefName: "main", isCrossRepository: false, state: "OPEN" };

async function run({
  argv = ARGS,
  view = VIEW,
  porcelain = "",
  branch = BRANCH,
  localHead = PRE,
  merged = MERGED,
  headAfterError = localHead,
  resolve = async () => ({ action: "clean_merge" }),
  push = ok(),
  reset = ok(),
  child = ok(JSON.stringify({ currentHeadSha: merged, preApprovalGate: GATE, nextAction: "ignored" })),
  reconcile = async () => ({ action: "none" }),
  target,
  cwd = "/lane",
} = {}) {
  const calls = [];
  const seen = { resolve: [], reconcile: [] };
  let head = localHead;
  let stdout = "";
  const runChild = async (command, args, env, stdinText, options) => {
    calls.push({ command, args, options });
    if (command === "gh") return view === null ? fail("gh down") : ok(JSON.stringify(view));
    if (command === process.execPath) return child;
    if (args[0] === "status") return ok(porcelain);
    if (args.includes("--abbrev-ref")) return ok(`${branch}\n`);
    if (args[0] === "rev-parse") return ok(`${head}\n`);
    if (args[0] === "push") return push;
    if (args[0] === "reset") return reset;
    throw new Error(`unexpected ${command} ${args.join(" ")}`);
  };
  // With `target`, the exported operation runs on the same stubs instead of the command.
  const invoke = target ? async (deps) => { stdout = JSON.stringify(await refreshPrBase(target, deps)); } : async (deps) => {
    const before = process.exitCode;
    await runCli(argv, deps);
    const code = process.exitCode;
    process.exitCode = before ?? 0;
    return code;
  };
  // The PR view is a client read and starts no child.
  installGhBridge(async () => (view === null ? fail("gh down") : ok(JSON.stringify(view))));
  const code = await invoke({
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: () => {} },
    cwd,
    env: FAKE_GITHUB_ENV,
    runChild,
    resolve: async (options) => {
      seen.resolve.push(options);
      let result;
      try {
        result = await resolve(options);
      } catch (error) {
        head = headAfterError;
        throw error;
      }
      head = merged;
      return result;
    },
    reconcile: async (options, deps) => {
      seen.reconcile.push({ options, deps });
      return reconcile(options, deps);
    },
  }).finally(removeGhBridge);
  const argvOf = (predicate) => calls.filter(predicate).map((call) => call.args);
  return {
    code,
    stdout,
    out: stdout.startsWith("{") ? JSON.parse(stdout) : null,
    calls,
    ...seen,
    pushes: argvOf((c) => c.args[0] === "push"),
    resets: argvOf((c) => c.args[0] === "reset"),
    children: argvOf((c) => c.command === process.execPath),
  };
}

test("a broken settings file refuses before the merge and the push", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "refresh-broken-settings-"));
  try {
    writeFileSync(path.join(cwd, ".devloops"), "gates: [\n");
    const r = await run({ cwd });
    assert.equal(r.code, 1);
    assert.match(r.out.error, /\.devloops/);
    assert.deepEqual(r.resolve, []);
    assert.deepEqual(r.pushes, []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a carried verdict pushes the merge, runs gate coordination once and prints verdict_current", async () => {
  const r = await run();
  assert.equal(r.code, 0);
  assert.deepEqual(r.pushes, [["push", "origin", BRANCH]]);
  assert.equal(r.children.length, 1);
  assert.match(r.children[0][0], /detect-pr-gate-coordination-state\.mts$/);
  assert.deepEqual(r.children[0].slice(1), ARGS);
  assert.deepEqual(r.out, {
    ok: true, action: "verdict_current", headSha: MERGED, preMergeHead: PRE, pushed: true,
    preApprovalGate: GATE, gateEvidence: { action: "none" },
  });
  assert.deepEqual(r.resolve, [{ base: "main", repoRoot: "/lane", verify: true, push: false }]);
});

test("the exported refreshPrBase gives the result of the command, refusals and bad arguments included", async () => {
  const target = { repo: "o/r", pr: 7 };
  for (const setup of [{}, { porcelain: " M a.mjs" }, { push: fail() }]) {
    assert.deepEqual((await run({ ...setup, target })).out, (await run(setup)).out);
  }
  const padded = await run({ target: { repo: " o/r ", pr: "7" } });
  assert.deepEqual(padded.reconcile[0].options, target);
  assert.deepEqual(padded.children[0].slice(1), ARGS);
  for (const bad of [{ repo: "nope", pr: 7 }, { repo: "o/r", pr: "0" }]) {
    const r = await run({ target: bad });
    assert.equal(r.out.ok, false);
    assert.equal(r.out.recovery, "fix the arguments and run the script again");
    assert.equal(r.calls.length, 0);
  }
});

test("every spawned child, reconcile's included, has a timeout and the lane cwd", async () => {
  const r = await run({
    reconcile: async (options, { runChild }) => {
      await runChild("gh", ["api", "x"]);
      return {};
    },
  });
  for (const call of r.calls) {
    assert.ok(call.options.timeoutMs > 0, call.args.join(" "));
    assert.equal(call.options.cwd, "/lane");
  }
});

for (const [name, child] of [["exits nonzero", fail()], ["prints no JSON", ok("not json")], ["prints a JSON non-object", ok("null")]]) {
  test(`a gate coordination child that ${name} refuses after the push`, async () => {
    const r = await run({ child });
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.equal(r.out.recovery, REPEAT);
    assert.equal(r.pushes.length, 1);
    assert.equal(r.reconcile.length, 0);
  });
}

test("verdict_current calls reconcile once and prints its result", async () => {
  const r = await run({ reconcile: async () => ({ refired: true }) });
  assert.equal(r.reconcile.length, 1);
  assert.deepEqual(r.reconcile[0].options, { repo: "o/r", pr: 7 });
  assert.deepEqual(r.out.gateEvidence, { refired: true });
});

test("a thrown reconcile error goes into gateEvidence.error and keeps verdict_current", async () => {
  const r = await run({ reconcile: async () => { throw new Error("no status"); } });
  assert.equal(r.code, 0);
  assert.equal(r.out.action, "verdict_current");
  assert.deepEqual(r.out.gateEvidence, { error: "no status" });
});

test("a resolver error prints coordinator_required with its conflict files and pushes nothing", async () => {
  const r = await run({
    resolve: async () => { throw Object.assign(new Error("Unresolvable merge conflict"), { conflictFiles: ["a.mjs"] }); },
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, {
    ok: true, action: "coordinator_required", reason: "resolver_error", error: "Unresolvable merge conflict",
    conflictFiles: ["a.mjs"], headSha: PRE, preMergeHead: PRE, pushed: false,
  });
  assert.equal(r.pushes.length, 0);
  assert.equal(r.children.length, 0);
});

test("a resolved conflict resets to the pre-merge head and pushes nothing", async () => {
  const r = await run({ resolve: async () => ({ action: "resolved" }) });
  assert.deepEqual(r.resets, [["reset", "--keep", PRE]]);
  assert.deepEqual(r.out, {
    ok: true, action: "coordinator_required", reason: "conflicts_resolved", headSha: PRE, preMergeHead: PRE, pushed: false,
  });
  assert.equal(r.pushes.length, 0);
});

test("a failed reset after a resolved conflict refuses with the coordinator recovery", async () => {
  const r = await run({ resolve: async () => ({ action: "resolved" }), reset: fail("local changes") });
  assert.equal(r.code, 1);
  assert.match(r.out.error, /local changes/);
  assert.equal(r.out.recovery, LOCAL);
});

for (const [name, gate] of [["false", { currentHeadClean: false }], ["absent", {}]]) {
  test(`currentHeadClean ${name} prints coordinator_required verdict_not_current`, async () => {
    const r = await run({ child: ok(JSON.stringify({ currentHeadSha: MERGED, preApprovalGate: gate })) });
    assert.equal(r.code, 0);
    assert.equal(r.out.action, "coordinator_required");
    assert.equal(r.out.reason, "verdict_not_current");
    assert.equal(r.out.pushed, true);
    assert.deepEqual(r.out.preApprovalGate, gate);
    assert.equal(r.reconcile.length, 0);
  });
}

for (const [name, setup, message] of [
  ["tracked changes", { porcelain: " M a.mjs\n" }, /tracked changes/],
  ["another branch", { branch: "other" }, /branch/],
  ["a head other than the PR head (crash between merge commit and push)", { localHead: MERGED }, /HEAD/],
  ["a branch name that git push reads as a force refspec", { branch: "+x", view: { ...VIEW, headRefName: "+x" } }, /branch/],
  ["a branch name that git push reads as a flag", { branch: "-f", view: { ...VIEW, headRefName: "-f" } }, /branch/],
  ["a cross-repository PR", { view: { ...VIEW, isCrossRepository: true } }, /cross-repository/],
]) {
  test(`${name} refuses before any merge`, async () => {
    const r = await run(setup);
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.match(r.out.error, message);
    assert.equal(r.out.recovery, LOCAL);
    assert.equal(r.resolve.length, 0);
    assert.equal(r.pushes.length, 0);
  });
}

for (const [state, recovery] of [
  ["CLOSED", "operator: reopen the PR and run the script again, or stop"],
  ["MERGED", "stop: a merged PR needs no base refresh"],
  [undefined, REPEAT],
]) {
  test(`a PR in state ${state ?? "missing"} refuses with a recovery before any merge or push`, async () => {
    const r = await run({ view: { ...VIEW, state } });
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.match(r.out.error, state ? /not OPEN/ : /no field state/);
    assert.equal(r.out.recovery, recovery);
    assert.equal(r.resolve.length, 0);
    assert.equal(r.pushes.length, 0);
  });
}

test("a PR view without isCrossRepository refuses before any merge", async () => {
  const r = await run({ view: { ...VIEW, isCrossRepository: undefined } });
  assert.match(r.out.error, /no field isCrossRepository/);
  assert.equal(r.out.recovery, REPEAT);
  assert.equal(r.pushes.length, 0);
});

test("a gh failure before the merge refuses with the repeat recovery", async () => {
  const r = await run({ view: null });
  assert.equal(r.code, 1);
  assert.equal(r.out.recovery, REPEAT);
  assert.equal(r.resolve.length, 0);
});

test("a PR view with a missing or empty ref field refuses with the repeat recovery", async () => {
  for (const key of ["headRefOid", "headRefName", "baseRefName"]) {
    for (const value of ["", undefined, null]) {
      const r = await run({ view: { ...VIEW, [key]: value } });
      assert.equal(r.code, 1, key);
      assert.equal(r.out.recovery, REPEAT, key);
      assert.equal(r.resolve.length, 0, key);
    }
  }
});

test("a resolver error that moved HEAD refuses with the local-state recovery", async () => {
  const r = await run({ resolve: async () => { throw new Error("verify failed"); }, headAfterError: MERGED });
  assert.equal(r.code, 1);
  assert.match(r.out.error, /verify failed/);
  assert.equal(r.out.recovery, LOCAL);
  assert.equal(r.pushes.length, 0);
});

test("a failed push resets to the pre-merge head and refuses", async () => {
  const r = await run({ push: fail("rejected") });
  assert.equal(r.code, 1);
  assert.deepEqual(r.resets, [["reset", "--keep", PRE]]);
  assert.match(r.out.error, /rejected/);
  assert.equal(r.out.recovery, REPEAT);
  assert.equal(r.children.length, 0);
});

test("a failed push with a failed reset refuses with the coordinator recovery", async () => {
  const r = await run({ push: fail("rejected"), reset: fail("local changes") });
  assert.equal(r.code, 1);
  assert.match(r.out.error, /rejected/);
  assert.match(r.out.error, /local changes/);
  assert.equal(r.out.recovery, LOCAL);
});

test("a child currentHeadSha other than the local HEAD refuses", async () => {
  const r = await run({ child: ok(JSON.stringify({ currentHeadSha: PRE, preApprovalGate: GATE })) });
  assert.equal(r.code, 1);
  assert.equal(r.out.recovery, RERUN);
});

for (const [name, argv] of [
  ["a malformed --repo", ["--repo", "nope", "--pr", "7"]],
  ["a malformed --pr", ["--repo", "o/r", "--pr", "x"]],
  ["a missing --repo", ["--pr", "7"]],
  ["a missing --pr", ["--repo", "o/r"]],
]) {
  test(`${name} exits 1 with a recovery`, async () => {
    const r = await run({ argv });
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.equal(r.out.recovery, "fix the arguments and run the script again");
    assert.equal(r.calls.length, 0);
  });
}

test("a rerun after a crash between push and carry write runs gate coordination again", async () => {
  const r = await run({ merged: PRE });
  assert.equal(r.children.length, 1);
  assert.equal(r.out.action, "verdict_current");
  assert.equal(r.out.headSha, r.out.preMergeHead);
});

test("two runs at the same head run gate coordination twice and both print verdict_current", async () => {
  const runs = [await run({ merged: PRE }), await run({ merged: PRE })];
  assert.equal(runs.flatMap((r) => r.children).length, 2);
  assert.deepEqual(runs.map((r) => r.out.action), ["verdict_current", "verdict_current"]);
});

test("the fixed refresh instruction is stored as instruction.correction", () => {
  const correction = "Base refresh only: run dev-loops-run --repo-root /lane scripts/loop/refresh-pr-base.mjs --repo o/r --pr 7 once, edit no file, and hand back its stdout JSON and exit code.";
  assert.deepEqual(normalizeWorkerInstruction({ correction }, { allowedCommands: [], classify: () => "targeted" }), { correction });
});
