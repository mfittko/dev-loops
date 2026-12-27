// A draft gate round through the real commands against one fake GitHub. Each
// command reads the files that the earlier commands wrote; the test writes only
// what the reviewer and judge agents would write.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, test } from "bun:test";
import { answerGh, createGitHubState, installFakeGh } from "../_github-fake.mjs";
import { addLocalOrigin, DEFAULT_TEST_PR_BODY, initGitFixture, NO_APPROVAL_KEY_ENV, runGitFixture, runIdFreeEnv } from "../_helpers.mjs";

const TOOL_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO = "o/r";
const PR = 7;
const GATE = "draft_gate";

// One repository for all scenarios; each scenario works on its own copy.
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gate-round-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const seed = path.join(base, "seed");
mkdirSync(seed);
initGitFixture(seed, { branch: "main", commit: null });
writeFileSync(path.join(seed, ".devloops"), "version: 1\n");
writeFileSync(path.join(seed, ".gitignore"), "tmp/\n");
writeFileSync(path.join(seed, "value.mjs"), "export const value = 1;\n");
runGitFixture(seed, ["add", "-A"]);
runGitFixture(seed, ["commit", "-qm", "base"]);
addLocalOrigin(seed);
runGitFixture(seed, ["checkout", "-qb", "feature"]);
writeFileSync(path.join(seed, "value.mjs"), "export const value = 2;\n");
runGitFixture(seed, ["commit", "-qam", "change"]);
const HEAD = runGitFixture(seed, ["rev-parse", "HEAD"]);

/** Runs the round from the context to the findings ledger; `findings` maps an angle to its reviewer's findings. */
function reviewRound(name, findings = {}) {
  const dir = path.join(base, name);
  const work = path.join(dir, "work");
  cpSync(seed, work, { recursive: true });
  const github = installFakeGh(dir, createGitHubState({
    repo: REPO,
    pr: {
      number: PR, title: "change", body: DEFAULT_TEST_PR_BODY, state: "OPEN", isDraft: true,
      url: `https://github.com/${REPO}/pull/${PR}`, headRefName: "feature", headRefOid: HEAD, baseRefName: "main",
      labels: [], closingIssuesReferences: [], author: { login: "author" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      files: [{ path: "value.mjs", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;" }],
    },
    checks: [{ id: 1, name: "test", status: "completed", conclusion: "success" }],
  }));
  const env = runIdFreeEnv({ ...NO_APPROVAL_KEY_ENV, PATH: `${github.binDir}${path.delimiter}${process.env.PATH}`, DEV_LOOPS_GH_STUB: "1" });
  const run = (script, args, exit = 0) => {
    const result = spawnSync("node", [path.join(TOOL_ROOT, script), ...args], { cwd: work, env, encoding: "utf8", timeout: 60_000 });
    // A command may swallow a failed gh call, so the fake's own list is checked too.
    assert.deepEqual(github.read().unknown, [], `${script}: unknown gh call\n${result.stderr}`);
    assert.equal(result.status, exit, `${script} exit ${result.status}\n${result.stderr}\n${result.stdout}`);
    // A command that refuses with exit 1 prints its JSON on stderr.
    return result.stdout || result.stderr;
  };
  const json = (script, args, exit) => JSON.parse(run(script, args, exit));

  const round = ["--repo", REPO, "--pr", String(PR), "--gate", GATE, "--head-sha", HEAD];
  const file = (suffix) => path.join(work, "tmp", "gate-context", "o-r", `pr-${PR}`, `${GATE}-${HEAD}.${suffix}`);
  run("scripts/loop/resolve-validation.mjs", ["--profile", "auto", ...round, "--base", "main"]);
  run("scripts/github/write-gate-context.mjs", [...round, "--harness", "claude", "--base", "main", "--validation-results", file("validation.json")]);
  run("scripts/loop/spec-context.mjs", ["--repo", REPO, "--pr", String(PR), "--content-file", file("diff"), "--head-sha", HEAD,
    "--spec-out", file("spec.json"), "--identity-out", file("spec-identity.json")]);
  const emitted = json("scripts/github/emit-fanout-dispatch.mjs", round);

  const reviews = path.join(work, "tmp", "gate-reviews", "o-r", `pr-${PR}`, `${GATE}-${HEAD}`);
  mkdirSync(reviews, { recursive: true });
  const reviewed = new Set();
  for (const unit of emitted.units) {
    // The reviewer: its two pulls, its sentinel and one artifact per angle.
    run("scripts/github/pull-work-order.mjs", [unit.executionIdentity]);
    run("scripts/github/pull-work-order.mjs", ["--role", "review", unit.executionIdentity]);
    run("scripts/github/verify-fresh-review-context.mjs", ["--scope", unit.scope, "--context-path", file("json"), "--prefix-file", file("briefing-prefix.txt")]);
    for (const angle of unit.angles) {
      reviewed.add(angle);
      const found = findings[angle] ?? [];
      writeFileSync(path.join(reviews, `${angle}.json`), JSON.stringify({
        angle, verdict: found.length > 0 ? "findings_present" : "clean", headSha: HEAD, executionIdentity: unit.executionIdentity, findings: found,
      }));
    }
  }
  for (const angle of Object.keys(findings)) assert.ok(reviewed.has(angle), `no unit reviews ${angle}`);
  const joined = json("scripts/loop/wait-for-gate-units.mjs", ["--emit-plan", file("emit-plan.json"),
    ...emitted.units.flatMap((unit) => ["--unit", unit.scope]), "--timeout", "30"]);
  assert.equal(joined.outcome, "all_done");

  const fanin = path.join(work, "tmp", "fanin");
  mkdirSync(fanin, { recursive: true });
  const ledger = path.join(fanin, "ledger.json");
  const consolidated = json("scripts/loop/consolidate-fanin.mjs", ["--repo", REPO, "--pr", String(PR), "--findings-dir", reviews, "--head-sha", HEAD, "--gate", GATE,
    "--expected-dispatch-units", String(emitted.count), "--out", path.join(fanin, "findings.json"), "--ledger-out", ledger,
    "--spec-authority", file("spec-identity.json"), "--emit-plan", file("emit-plan.json")]);
  const judgeEmit = json("scripts/loop/emit-judge-work-order.mjs", [...round, "--findings-file", ledger,
    "--spec-file", file("spec.json"), "--identity-file", file("spec-identity.json"), "--tmp-root", path.join(work, "tmp")]);
  return { work, github, run, json, round, file, fanin, ledger, consolidated, judgeEmit };
}

/** The draft gate state that the merge checks read back from GitHub. Exit 1: no pre_approval_gate verdict yet. */
const draftGateState = ({ json }) => json("scripts/github/detect-checkpoint-evidence.mjs", ["--repo", REPO, "--pr", String(PR)], 1);

test("the fake answers a review thread query only for its own repository and pull request", () => {
  const state = createGitHubState({ repo: REPO, pr: { number: PR }, checks: [] });
  const ask = (owner, name, pr) => answerGh(state, ["api", "graphql", "--field", `owner=${owner}`, "--field", `name=${name}`,
    "--field", `pr=${pr}`, "--field", "query=query { reviewThreads(first: 1) }"]);
  assert.deepEqual(ask("o", "r", PR).data.repository.pullRequest.reviewThreads.nodes, []);
  for (const wrong of [["other", "r", PR], ["o", "other", PR], ["o", "r", undefined]]) {
    assert.throws(() => ask(...wrong), /unknown call/);
  }
});

describe("gate round through the real commands", () => {
  test("a clean draft round posts a clean verdict", () => {
    const r = reviewRound("clean");
    assert.equal(r.consolidated.overallVerdict, "clean");
    assert.equal(r.judgeEmit.judgeSkipped?.reason, "no_findings");
    const log = r.json("scripts/github/write-gate-findings-log.mjs", [...r.round, "--findings-file", r.ledger, "--spec-authority", r.file("spec-identity.json")]);
    r.run("scripts/github/upsert-checkpoint-verdict.mjs", [...r.round, "--findings-ledger", log.path]);

    const { writes } = r.github.read();
    assert.deepEqual(writes.map((w) => w.type), ["review"]);
    assert.match(writes[0].body, /\*\*Verdict:\*\* clean/);
    const state = draftGateState(r);
    assert.equal(state.draftGate.verdict, "clean");
    assert.equal(state.draftGate.headSha, HEAD);
    assert.equal(state.error, "Pre-merge gate evidence check failed: missing visible clean current-head pre_approval_gate comment");
  }, 120_000);

  test("a draft round with one act finding reaches the fixer order", () => {
    const r = reviewRound("act", {
      correctness: [{ severity: "high", summary: "value.mjs exports the wrong value", file: "value.mjs", line: 1, recommendation: "export 1" }],
    });
    assert.equal(r.consolidated.severityCounts.high, 1);
    const judge = r.judgeEmit.executionIdentity;
    r.run("scripts/github/pull-work-order.mjs", [judge]);
    r.run("scripts/github/pull-work-order.mjs", ["--role", "judge", judge]);
    const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
    const [verdictPath, authorityPath] = readJson(r.judgeEmit.planPath).workOrder.outputRefs.map((ref) => path.resolve(r.work, ref));
    const identity = readJson(r.file("spec-identity.json"));
    mkdirSync(path.dirname(verdictPath), { recursive: true });
    writeFileSync(verdictPath, JSON.stringify({
      headSha: HEAD,
      scopeDrift: { verdict: "within_scope", rationale: "the finding is in the changed file" },
      dispositions: [{
        index: 0, disposition: "act", rationale: "ac:0", criterion: "ac:0", title: "Wrong value",
        detail: "value.mjs exports 2.", fix: "Export 1.",
      }],
    }));
    writeFileSync(authorityPath, JSON.stringify({
      ...identity,
      decisions: [{ ...identity, index: 0, outcome: "valid_compliant", rationale: "ac:0", authorizedRemediation: "Export 1.", defectClass: "wrong value", siteQuery: "value" }],
    }));
    const judged = path.join(r.work, "tmp", "gate-judge", "o-r", `pr-${PR}`, `${GATE}-${HEAD}`);
    const actList = path.join(judged, "act-list.json");
    const enriched = path.join(r.fanin, "enriched-ledger.json");
    const passed = r.json("scripts/loop/judge-pass.mjs", [...r.round, "--findings-file", r.ledger, "--judge-verdict", verdictPath,
      "--judge-plan", r.judgeEmit.planPath, "--out", actList, "--ledger-out", enriched, "--approvals-out", path.join(judged, "approvals.json"),
      "--spec-file", r.file("spec.json"), "--content-digest", identity.contentDigest, "--spec-authority-verdict", authorityPath]);
    assert.equal(passed.counts.act, 1);
    const log = r.json("scripts/github/write-gate-findings-log.mjs", [...r.round, "--findings-file", enriched, "--judge-verdict", verdictPath,
      "--spec-authority", r.file("spec-identity.json")]);
    r.run("scripts/github/upsert-checkpoint-verdict.mjs", [...r.round, "--findings-ledger", log.path]);
    const state = draftGateState(r);
    const fixer = r.json("scripts/loop/emit-fixer-work-order.mjs", ["--harness", "claude", "--repo", REPO, "--pr", String(PR), "--head-sha", HEAD,
      "--phase", "full", "--act-list-file", actList, "--gate", GATE]);
    const order = r.run("scripts/github/pull-work-order.mjs", [fixer.executionIdentity]);

    assert.equal(readJson(log.path).verdict, "findings_present");
    const { writes, threads } = r.github.read();
    assert.deepEqual(writes.map((w) => w.type), ["review"]);
    assert.match(writes[0].body, /\*\*Verdict:\*\* findings_present/);
    // The finding is on a changed line, so it is an inline comment with its own thread.
    assert.deepEqual(writes[0].comments.map((c) => [c.path, c.line]), [["value.mjs", 1]]);
    assert.match(writes[0].comments[0].body, /judge: act[\s\S]*value\.mjs exports the wrong value/);
    assert.equal(threads.length, 1);
    assert.equal(state.draftGate.verdict, "findings_present");
    assert.equal(state.draftGate.headSha, HEAD);
    assert.equal(state.error, "Pre-merge gate evidence check failed: missing visible clean draft_gate comment; missing visible clean current-head pre_approval_gate comment; unresolved review threads present (1); must resolve all threads before merge");
    const pinned = order.match(/required act-list: `([^`]+)`/)?.[1];
    assert.match(readFileSync(pinned, "utf8"), /value\.mjs exports the wrong value/);
  }, 120_000);
});
