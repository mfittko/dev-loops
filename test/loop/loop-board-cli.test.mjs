import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { recordGateState } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { runCli } from "../../scripts/loop/loop-board.mts";
import { initGitFixture, runGitFixture, runNode, withTempDir, writeGhStub } from "../_helpers.mjs";

const scriptPath = fileURLToPath(new URL("../../scripts/loop/loop-board.mts", import.meta.url));
const sink = () => {
  const chunks = [];
  return { write: (chunk) => { chunks.push(String(chunk)); return true; }, text: () => chunks.join("") };
};
const put = async (file, body) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof body === "string" ? body : JSON.stringify(body));
};
const claimFile = (dir, pr) => path.join(dir, ".pi", "runner-coordination", "o", "r", `pr-${pr}.json`);
const orderDir = (dir, n) => path.join(dir, "tmp", "coordinator-work-orders", "O-r", String(n));
const claim = (pr) => ({ schemaVersion: 2, target: { repo: "o/r", pr }, activeRun: { runId: "run-a", claimedAt: new Date().toISOString() }, history: [] });
const openPr = (number) => ({ number, title: `fix: change ${number}`, body: "", url: `u${number}`, author: { login: "me" }, isDraft: false, headRefOid: `head${number}`, baseRefName: "main", mergeStateStatus: "CLEAN", statusCheckRollup: [], closingIssuesReferences: [] });
const answer = (value, code = 0) => ({ code, stdout: JSON.stringify(value), stderr: "" });
const gh = ({ prs = [], repository = {}, graphql, calls = [] } = {}) => async (command, args, _env, _stdin, options) => {
  calls.push({ command, args, timeoutMs: options.timeoutMs });
  if (args[0] === "pr") return answer(prs);
  return graphql ?? answer({ data: { repository: { milestones: { nodes: [] }, pullRequests: { nodes: [] }, ...repository } } });
};
const board = async (dir, options = {}) => {
  const stdout = sink();
  process.exitCode = 0;
  await runCli(["--repo", "o/r", "--json"], { stdout, cwd: dir, env: {}, runChild: gh(options) });
  assert.equal(process.exitCode, 0);
  return JSON.parse(stdout.text());
};

test("a refresh makes two gh calls for 4 and for 10 changes and reads no gate", async () => {
  await withTempDir(async (dir) => {
    for (const count of [4, 10]) {
      const prs = Array.from({ length: count }, (_, i) => openPr(i + 1));
      for (const pr of prs) await put(claimFile(dir, pr.number), claim(pr.number));
      const calls = [];
      const out = await board(dir, { prs, calls });
      assert.equal(out.units.length, count);
      assert.deepEqual(calls.map((c) => [c.command, c.args[0], c.args[1], c.timeoutMs]), [["gh", "pr", "list", 60_000], ["gh", "api", "graphql", 60_000]]);
    }
  });
});

test("reads work orders, hand-backs and gate records, and queries each issue without a PR", async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    await put(path.join(orderDir(dir, 3), "current.json"), { workOrderRef: "r", executionIdentity: `c${now}-aaaaaaaa` });
    await put(path.join(orderDir(dir, 3), "board-handback.json"),{ executionIdentity: `c${now}-aaaaaaaa`, at: new Date(now).toISOString(), pr: null, openQuestions: [{ question: "Which?", scope: "denial" }] });
    // Without an execution identity (written before this change) and damaged: the file time lists the change.
    await put(path.join(orderDir(dir, 4), "current.json"), { workOrderRef: "r" });
    await put(path.join(orderDir(dir, 5), "current.json"), "not json");
    await put(path.join(orderDir(dir, 5), "board-handback.json"), "not json");
    await put(path.join(orderDir(dir, "light-0123456789abcdef"), "current.json"), { workOrderRef: "r" });
    const calls = [];
    const issue = { __typename: "Issue", state: "OPEN", title: "Three", url: "u3", author: { login: "me" } };
    const out = await board(dir, { calls, repository: { i3: issue, i4: issue, i5: issue } });
    assert.deepEqual(out.units.map((u) => [u.issue, u.state, u.decision?.text ?? null]), [[3, "decision", "Which?"], [4, "unknown", null], [5, "unknown", null]]);
    const query = calls[1].args.find((a) => a.startsWith("query="));
    for (const n of [3, 4, 5]) assert.ok(query.includes(`i${n}:issueOrPullRequest(number:${n})`), query);
    assert.deepEqual(calls[1].args.filter((a) => /^(owner|name)=/.test(a)), ["owner=o", "name=r"]);
  });
});

test("a missing or damaged gate record gives null fields", async () => {
  await withTempDir(async (dir) => {
    await put(path.join(dir, "tmp", "gate-coordination", "o-r", "pr-2", "result.json"), "not json");
    await put(path.join(dir, "tmp", "gate-coordination", "o-r", "pr-3", "result.json"), { nextAction: "wait_for_ci" });
    const out = await board(dir, { prs: [openPr(1), openPr(2), openPr(3)] });
    for (const unit of out.units) {
      assert.deepEqual([unit.lifecycleState, unit.nextAction, unit.stateReadAt, unit.stateOfOldHead, unit.error], [null, null, null, null, undefined]);
    }
  });
});

test("shows a gate state that a worktree wrote for a PR that changes the gate toolchain", async () => {
  await withTempDir(async (dir) => {
    const main = path.join(dir, "main");
    const worktree = path.join(dir, "worktree");
    await mkdir(main);
    initGitFixture(main);
    runGitFixture(main, ["worktree", "add", "-q", worktree]);
    await recordGateState({ repo: "O/r", pr: 1 }, { currentHeadSha: "head1", lifecycleState: "life", nextAction: "run_draft_gate", reason: "why", mergeStateStatus: "CLEAN", toolchain: { selfHosting: true } }, { repoRoot: worktree });
    await put(claimFile(main, 1), claim(1));
    const [unit] = (await board(main, { prs: [openPr(1)] })).units;
    assert.deepEqual([unit.nextAction, unit.lifecycleState, unit.stateOfOldHead, unit.state, unit.stateText, unit.error], ["run_draft_gate", "life", false, "running", "Waits for the draft review", undefined]);
    assert.deepEqual(unit.rounds, { draft_gate: 0, pre_approval_gate: 0 });
  });
});

test("reads humanMergeOnly from the config of the checkout", async () => {
  await withTempDir(async (dir) => {
    await recordGateState({ repo: "o/r", pr: 1 }, { currentHeadSha: "head1", nextAction: "await_final_human_approval" }, { repoRoot: dir });
    await put(claimFile(dir, 1), claim(1));
    const read = async (yaml) => {
      await writeFile(path.join(dir, ".devloops"), yaml);
      return (await board(dir, { prs: [openPr(1)] })).units[0].state;
    };
    assert.equal(await read("version: 1\nautonomy:\n  humanMergeOnly: false\n"), "ready_to_merge");
    assert.equal(await read("version: 1\nautonomy:\n  humanMergeOnly: true\n"), "decision");
    assert.equal(await read("autonomy: [\n"), "decision");
  });
});

test("keeps the release and the changes of a partly failed query, and a null release without data", async () => {
  await withTempDir(async (dir) => {
    await put(claimFile(dir, 1), claim(1));
    const milestones = { nodes: [{ title: "v1", dueOn: null, issues: { totalCount: 1, nodes: [{ number: 2, title: "Two" }] } }] };
    const partial = answer({ data: { repository: { milestones, pullRequests: { nodes: [] }, i9: null } }, errors: [{ message: "no issue 9" }] }, 1);
    assert.equal((await board(dir, { prs: [openPr(1)], graphql: partial })).release.title, "v1");
    for (const graphql of [{ code: 1, stdout: "", stderr: "gh: offline" }, answer({ errors: [{ message: "rate limit" }] }, 1)]) {
      const out = await board(dir, { prs: [openPr(1)], graphql });
      assert.deepEqual([out.release, out.units.map((u) => u.pr)], [null, [1]]);
    }
  });
});

test("an absent record and coordination directory gives an empty board without a Claude Code environment", async () => {
  await withTempDir(async (dir) => {
    const out = await board(dir);
    assert.deepEqual([out.ok, out.units, out.operatorActions, out.release, out.silentAfterMinutes], [true, [], [], null, 20]);
  });
});

test("a coordination file that loads no state gives an error row", async () => {
  await withTempDir(async (dir) => {
    await put(claimFile(dir, 1), "null");
    const out = await board(dir, { prs: [openPr(1)] });
    assert.deepEqual(out.units.map((u) => [u.pr, /holds no state/.test(u.error), u.where]), [[1, true, "here"]]);
  });
});

test("lists the open PRs with one bounded gh call", async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    await board(dir, { calls });
    assert.deepEqual(calls[0].args, ["pr", "list", "--repo", "o/r", "--state", "open", "--limit", "1000", "--json", "number,title,body,url,author,isDraft,headRefOid,baseRefName,mergeStateStatus,statusCheckRollup,closingIssuesReferences"]);
  });
});

test("a failed open PR list prints a JSON error on stderr and exits 1", async () => {
  await withTempDir(async (dir) => {
    const { env } = await writeGhStub(dir, [{ exitCode: 1, stderr: "gh: offline" }]);
    const result = await runNode(scriptPath, ["--repo", "o/r"], { cwd: dir, env });
    assert.equal(result.code, 1, result.stderr);
    const error = JSON.parse(result.stderr.trim().split("\n").at(-1));
    assert.equal(error.ok, false);
    assert.match(error.error, /gh pr list failed: gh: offline/);
    assert.equal(result.stdout, "");
  });
});

test("a failed repo auto-detection names --repo", async () => {
  await withTempDir(async (dir) => {
    const stderr = sink();
    await runCli([], { cwd: dir, env: {}, stderr });
    assert.equal(process.exitCode, 1);
    assert.match(stderr.text(), /Repo auto-detection failed\. Set origin remote or use --repo\./);
    process.exitCode = 0;
  });
});

test("with two slug directories that differ in case, the newest work order and hand-back win", async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    const old = now - 25 * 3_600_000;
    const write = async (slug, n, ms, question) => {
      const base = path.join(dir, "tmp", "coordinator-work-orders", slug, String(n));
      const executionIdentity = `c${ms}-aaaaaaaa`;
      await put(path.join(base, "current.json"), { workOrderRef: "r", executionIdentity });
      await put(path.join(base, "board-handback.json"), { executionIdentity, at: new Date(ms).toISOString(), pr: null, openQuestions: [{ question, scope: "denial" }] });
    };
    // The newer records are written last, so a case-insensitive file system keeps them too.
    await write("o-r", 3, old, "Old 3?");
    await write("O-r", 4, old, "Old 4?");
    await write("O-r", 3, now, "New 3?");
    await write("o-r", 4, now, "New 4?");
    const out = await board(dir);
    const at = new Date(now).toISOString();
    assert.deepEqual(out.units.map((u) => [u.issue, u.decision?.text, u.lastEventAt]), [[3, "New 3?", at], [4, "New 4?", at]]);
  });
});

test("reads the ux-<n> unit directory of an issue, and the newer record of <n> and ux-<n> wins", async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    const write = async (name, ms, question) => {
      const executionIdentity = `c${ms}-aaaaaaaa`;
      await put(path.join(orderDir(dir, name), "current.json"), { workOrderRef: "r", executionIdentity });
      await put(path.join(orderDir(dir, name), "board-handback.json"), { executionIdentity, at: new Date(ms).toISOString(), pr: null, openQuestions: [{ question, scope: "denial" }] });
    };
    await write("ux-5", now, "Only ux?");
    await write("6", now - 60_000, "Old 6?");
    await write("ux-6", now, "New ux 6?");
    await write("7", now, "New 7?");
    await write("ux-7", now - 60_000, "Old ux 7?");
    for (const name of ["ux-", "ux-0", "light-0123456789abcdef"]) await write(name, now, "Never?");
    const out = await board(dir);
    assert.deepEqual(out.units.map((u) => [u.issue, u.state, u.decision?.text]).sort((a, b) => a[0] - b[0]), [[5, "decision", "Only ux?"], [6, "decision", "New ux 6?"], [7, "decision", "New 7?"]]);
  });
});

test("an execution identity outside the date range keeps every change, with no decision", async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    const damaged = "c99999999999999999-aaaaaaaa";
    await put(path.join(orderDir(dir, 3), "current.json"), { workOrderRef: "r", executionIdentity: damaged });
    await put(path.join(orderDir(dir, 4), "current.json"), { workOrderRef: "r", executionIdentity: `c${now}-aaaaaaaa` });
    await put(path.join(orderDir(dir, 4), "board-handback.json"), { executionIdentity: damaged, at: new Date(now).toISOString(), pr: null, openQuestions: [{ question: "Which?", scope: "denial" }] });
    const out = await board(dir);
    // Issue 3 has only its file time, which is no event.
    assert.deepEqual(out.units.map((u) => [u.issue, u.decision, u.lastEventAt]), [[3, null, null], [4, null, new Date(now).toISOString()]]);
  });
});

for (const args of [["--nope"],["extra"], ["--repo"], ["--repo", "../x"]]) {
  test(`${args.join(" ")} prints a JSON error on stderr and exits 2`, async () => {
    const result = await runNode(scriptPath, args);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(JSON.parse(result.stderr.trim().split("\n").at(-1)).ok, false);
    assert.equal(result.stdout, "");
  });
}
