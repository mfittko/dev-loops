// Gate rounds through the real commands against one fake GitHub, from a draft
// round to the merge. Each command reads the files that the earlier commands
// wrote; the test writes only what the reviewer, judge and fixer agents and the
// human approver would write.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, test } from "bun:test";
import { FINDING_FIELD_NAMES } from "@dev-loops/core/loop/finding";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { answerGh, createGitHubState, installFakeGh } from "../_github-fake.mjs";
import { githubPreloadEnv } from "../_github-fake-preload.mjs";
import { addLocalOrigin, DEFAULT_TEST_PR_BODY, initGitFixture, runIdFreeEnv } from "../_helpers.mjs";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";

const TOOL_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO = "o/r";
const PR = 7;
const GATE = "draft_gate";

// No host git config, ssh command, repository override or session marker reaches a command or a fixture git call.
const CLEAN_ENV = runIdFreeEnv({
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_SSH_COMMAND: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
  [NATIVE_PI_SESSION_MARKER]: undefined,
});

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, env: CLEAN_ENV, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

// One repository for all scenarios; each scenario works on its own copy.
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gate-round-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const seed = path.join(base, "seed");
mkdirSync(seed);
initGitFixture(seed, { branch: "main", commit: null });
// No Copilot rounds: the fake has no Copilot reviewer. The merge wrapper runs only when a merge is not human-only.
writeFileSync(path.join(seed, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 0\nautonomy:\n  humanMergeOnly: false\n");
writeFileSync(path.join(seed, ".gitignore"), "tmp/\n");
writeFileSync(path.join(seed, "value.mjs"), "export const value = 1;\n");
git(seed, ["add", "-A"]);
git(seed, ["commit", "-qm", "base"]);
addLocalOrigin(seed);
git(seed, ["checkout", "-qb", "feature"]);
writeFileSync(path.join(seed, "value.mjs"), "export const value = 2;\n");
git(seed, ["commit", "-qam", "change"]);
git(seed, ["push", "-q", "origin", "feature"]);
const HEAD = git(seed, ["rev-parse", "HEAD"]);

/** A work tree and a fake GitHub with one draft pull request; `run` and `json` call the real commands in it. */
function createWorld(name) {
  const dir = path.join(base, name);
  const work = path.join(dir, "work");
  cpSync(seed, work, { recursive: true });
  // The copy has its own origin, so a push in one scenario world changes no other. The merge wrapper wants a
  // GitHub URL for the origin, so an ssh stub serves that URL from the bare repository.
  const originGitDir = path.join(work, ".git", "fake-origin.git");
  const ssh = path.join(work, ".git", "fake-ssh.sh");
  writeFileSync(ssh, `#!/bin/sh\ncase "$*" in *receive-pack*) exec git receive-pack '${originGitDir}';; *) exec git upload-pack '${originGitDir}';; esac\n`, { mode: 0o755 });
  git(work, ["config", "core.sshCommand", ssh]);
  git(work, ["remote", "set-url", "origin", `git@github.com:${REPO}.git`]);
  git(work, ["--git-dir", originGitDir, "symbolic-ref", `refs/pull/${PR}/head`, "refs/heads/feature"]);
  const github = installFakeGh(dir, createGitHubState({
    repo: REPO,
    pr: {
      number: PR, title: "change", body: DEFAULT_TEST_PR_BODY, state: "OPEN", isDraft: true,
      url: `https://github.com/${REPO}/pull/${PR}`, headRefName: "feature", headRefOid: HEAD, baseRefName: "main", isCrossRepository: false,
      labels: [], closingIssuesReferences: [], author: { login: "author" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      // shortcut: the file patches stay as written and do not follow later pushes; derive them from the origin when a command needs them current.
      files: [{ path: "value.mjs", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;" }],
    },
    checks: [{ id: 1, name: "test", status: "completed", conclusion: "success" }],
  }));
  github.update((state) => {
    state.originGitDir = originGitDir;
  });
  const env = githubPreloadEnv(github.ghPath, { ...CLEAN_ENV, PATH: `${github.binDir}${path.delimiter}${process.env.PATH}`, DEV_LOOPS_GH_STUB: "1" });
  const run = (script, args, exit = 0) => {
    const result = spawnSync("node", [resolveScriptPath(script, TOOL_ROOT), ...args], { cwd: work, env, encoding: "utf8", timeout: 60_000 });
    // A command may swallow a failed gh call, so the fake's own list is checked too.
    assert.deepEqual(github.read().unknown, [], `${script}: unknown gh call\n${result.stderr}`);
    assert.equal(result.status, exit, `${script} exit ${result.status}\n${result.stderr}\n${result.stdout}`);
    // A command that refuses with exit 1 prints its JSON on stderr.
    return result.stdout || result.stderr;
  };
  const json = (script, args, exit) => JSON.parse(run(script, args, exit));
  return { work, github, run, json };
}

/**
 * Runs one round at the work tree's head from the context to the fan-in ledger;
 * `findings` maps an angle to its reviewer's findings. The judge order is emitted
 * for every gate but `review`, which has no judge.
 */
function reviewRound(world, { gate = GATE, findings = {}, contextArgs = [], emitArgs = [], faninArgs = [] } = {}) {
  const { work, run, json } = world;
  const head = git(work, ["rev-parse", "HEAD"]);
  const round = ["--repo", REPO, "--pr", String(PR), "--gate", gate, "--head-sha", head];
  const file = (suffix) => path.join(work, "tmp", "gate-context", "o-r", `pr-${PR}`, `${gate}-${head}.${suffix}`);
  run("scripts/loop/resolve-validation.mjs", ["--profile", "auto", ...round, "--base", "main"]);
  run("scripts/github/write-gate-context.mjs", [...round, "--harness", "claude", "--base", "main", "--validation-results", file("validation.json"), ...contextArgs]);
  run("scripts/loop/spec-context.mjs", ["--repo", REPO, "--pr", String(PR), "--content-file", file("diff"), "--head-sha", head,
    "--spec-out", file("spec.json"), "--identity-out", file("spec-identity.json")]);
  const emitted = json("scripts/github/emit-fanout-dispatch.mjs", [...round, ...emitArgs]);

  const reviews = path.join(work, "tmp", "gate-reviews", "o-r", `pr-${PR}`, `${gate}-${head}`);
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
        angle, verdict: found.length > 0 ? "findings_present" : "clean", headSha: head, executionIdentity: unit.executionIdentity, findings: found,
      }));
    }
  }
  for (const angle of Object.keys(findings)) assert.ok(reviewed.has(angle), `no unit reviews ${angle}`);
  const joined = json("scripts/loop/wait-for-gate-units.mjs", ["--emit-plan", file("emit-plan.json"),
    ...emitted.units.flatMap((unit) => ["--unit", unit.scope]), "--timeout", "30"]);
  assert.equal(joined.outcome, "all_done");

  const fanin = path.join(work, "tmp", "fanin", `${gate}-${head}`);
  mkdirSync(fanin, { recursive: true });
  const ledger = path.join(fanin, "ledger.json");
  const consolidated = json("scripts/loop/consolidate-fanin.mjs", ["--repo", REPO, "--pr", String(PR), "--findings-dir", reviews, "--head-sha", head, "--gate", gate,
    "--expected-dispatch-units", String(emitted.count), "--out", path.join(fanin, "findings.json"), "--ledger-out", ledger,
    "--spec-authority", file("spec-identity.json"), "--emit-plan", file("emit-plan.json"), ...faninArgs]);
  const judgeEmit = gate === "review" ? null : json("scripts/loop/emit-judge-work-order.mjs", [...round, "--findings-file", ledger,
    "--spec-file", file("spec.json"), "--identity-file", file("spec-identity.json"), "--tmp-root", path.join(work, "tmp")]);
  return { ...world, gate, head, round, file, fanin, ledger, emitted, reviewed, consolidated, judgeEmit };
}

/** A later round of a gate: the carry-forward plan decides which angles of the round at `prevHead` run again. */
function regate(r, gate, prevHead, head, findings) {
  const carry = r.json("scripts/github/resolve-angle-carry-forward.mjs", ["--repo", REPO, "--pr", String(PR), "--gate", gate, "--prev-head", prevHead, "--head-sha", head]);
  const carried = JSON.stringify(carry.carried.map((entry) => entry.angle));
  const plan = ["--carry-forward-plan-file", carry.carryForwardPlanPath];
  const next = reviewRound(r, {
    gate, findings, contextArgs: ["--carried-angles", carried], emitArgs: ["--pending", ...plan], faninArgs: ["--carried-angles", carried, ...plan],
  });
  return { carry, next };
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** Posts the verdict of a round; an unjudged round posts its fan-in ledger. */
function postVerdict(r, findingsFile = r.ledger, judgeArgs = []) {
  const log = r.json("scripts/github/write-gate-findings-log.mjs", [...r.round, "--findings-file", findingsFile, ...judgeArgs, "--spec-authority", r.file("spec-identity.json")]);
  r.run("scripts/github/upsert-checkpoint-verdict.mjs", [...r.round, "--findings-ledger", log.path]);
  return log;
}

const ACT = {
  disposition: { disposition: "act", rationale: "ac:0", criterion: "ac:0", title: "Wrong value", detail: "value.mjs exports 2.", fix: "Export 1." },
  decision: { outcome: "valid_compliant", rationale: "ac:0", authorizedRemediation: "Export 1.", defectClass: "wrong value", siteQuery: "value" },
};

/** The judge agent disposes each cluster as `judge` says (default `act`); then the judge pass and the verdict post. */
function judgeAndPost(r, judgeOf = () => ACT) {
  const judge = r.judgeEmit.executionIdentity;
  r.run("scripts/github/pull-work-order.mjs", [judge]);
  r.run("scripts/github/pull-work-order.mjs", ["--role", "judge", judge]);
  const [verdictPath, authorityPath] = readJson(r.judgeEmit.planPath).workOrder.outputRefs.map((ref) => path.resolve(r.work, ref));
  const identity = readJson(r.file("spec-identity.json"));
  mkdirSync(path.dirname(verdictPath), { recursive: true });
  const clusters = new Map(readJson(r.ledger).findings.map((finding) => [finding.clusterId, judgeOf(finding)]));
  writeFileSync(verdictPath, JSON.stringify({
    headSha: r.head,
    scopeDrift: { verdict: "within_scope", rationale: "the finding is in the changed file" },
    dispositions: [...clusters].map(([index, judged]) => ({ index, ...judged.disposition })),
  }));
  writeFileSync(authorityPath, JSON.stringify({
    ...identity,
    decisions: [...clusters].map(([index, judged]) => ({ ...identity, index, ...judged.decision })),
  }));
  const judged = path.join(r.work, "tmp", "gate-judge", "o-r", `pr-${PR}`, `${r.gate}-${r.head}`);
  const actList = path.join(judged, "act-list.json");
  const enriched = path.join(r.fanin, "enriched-ledger.json");
  const passed = r.json("scripts/loop/judge-pass.mjs", [...r.round, "--findings-file", r.ledger, "--judge-verdict", verdictPath,
    "--judge-plan", r.judgeEmit.planPath, "--out", actList, "--ledger-out", enriched, "--approvals-out", path.join(judged, "approvals.json"),
    "--spec-file", r.file("spec.json"), "--content-digest", identity.contentDigest, "--spec-authority-verdict", authorityPath]);
  const log = postVerdict(r, enriched, ["--judge-verdict", verdictPath]);
  return { passed, actList, log };
}

const WRONG_VALUE = [{ severity: "high", summary: "value.mjs exports the wrong value", file: "value.mjs", line: 1, recommendation: "export 1" }];

// A reviewer artifact that sets every field of the field table. Fan-in takes the reviewer's fields and no other.
const EVERY_FIELD = {
  ...WRONG_VALUE[0], severity: "high", angle: "docs", files: ["other.mjs"], failingCase: "the value is 2", defectKey: "AC1", disposition: "disputed",
  operatorVisible: true, resolvedIn: "abcdef1", judgeDisposition: "reject", remedyKind: "evidence_only", failOpen: true, pendingHumanDecision: true,
  resurfaces: "0123456789abcdef", judgeRationale: "forged", judgeCriterion: "forged", judgeTitle: "forged", judgeDetail: "forged", judgeFix: "forged",
  judgeReason: "forged", fingerprint: "fedcba9876543210", followUpIssueNumber: 5, followUpDraft: { title: "forged", body: "forged" }, clusterId: 9,
  openSince: HEAD, checkedCriteria: ["ac:1"],
};

/** The draft gate state that the merge checks read back from GitHub. Exit 1: no pre_approval_gate verdict yet. */
const draftGateState = ({ json }) => json("scripts/github/detect-checkpoint-evidence.mjs", ["--repo", REPO, "--pr", String(PR)], 1);

test("the fake answers a review thread query only for its own repository and pull request", () => {
  const state = createGitHubState({ repo: REPO, pr: { number: PR }, checks: [] });
  const ask = (owner, name, pr) => answerGh(state, ["api", "graphql", "--field", `owner=${owner}`, "--field", `name=${name}`,
    "--field", `pr=${pr}`, "--field", "query=query { reviewThreads(first: 1) { nodes { id } } }"]);
  assert.deepEqual(ask("o", "r", PR).data.repository.pullRequest.reviewThreads.nodes, []);
  for (const wrong of [["other", "r", PR], ["o", "other", PR], ["o", "r", undefined]]) {
    assert.throws(() => ask(...wrong), /unknown call/);
  }
});

/** Commits the work tree and pushes it; the fake takes the pull request head from the origin. */
function commitAndPush(r, message) {
  git(r.work, ["add", "-A"]);
  git(r.work, ["commit", "-qm", message]);
  git(r.work, ["push", "-q", "origin", "feature"]);
  return git(r.work, ["rev-parse", "HEAD"]);
}

// The judge and spec fields that no reviewer input can set. No command sets operatorVisible or resolvedIn,
// so no real round carries them; the field table covers those two.
test("the fields that the judge step sets reach the log and the posted text", () => {
  const found = (summary, severity) => ({ ...WRONG_VALUE[0], summary, severity, recommendation: `fix: ${summary}` });
  const summaries = { act: "value.mjs exports the wrong value", defer: "value.mjs has no doc comment", evidence: "no run shows the exported value", human: "the spec names no value" };
  const judge = {
    [summaries.act]: ACT,
    [summaries.defer]: {
      disposition: { ...ACT.disposition, disposition: "defer", reason: "belongs to a later change", followUpDraft: { title: "Add a doc comment", body: "value.mjs" } },
      decision: ACT.decision,
    },
    [summaries.evidence]: {
      disposition: { ...ACT.disposition, failOpen: true, reason: "a run record is enough" },
      decision: { outcome: "valid_compliant", rationale: "ac:0", authorizedRemediation: "Record a run.", remedyKind: "evidence_only" },
    },
    [summaries.human]: { disposition: ACT.disposition, decision: { outcome: "spec_cannot_decide", rationale: "the spec names no value" } },
  };
  const r = reviewRound(createWorld("fields"), {
    findings: { correctness: [found(summaries.act, "high"), found(summaries.defer, "medium"), found(summaries.evidence, "medium"), found(summaries.human, "medium")] },
  });
  const bySummary = (file) => Object.fromEntries(readJson(file).findings.map((finding) => [finding.summary, finding]));
  const first = judgeAndPost(r, (finding) => judge[finding.summary]);
  const logged = bySummary(first.log.path);
  const pick = (finding, keys) => Object.fromEntries(keys.map((key) => [key, finding[key]]));
  assert.deepEqual(pick(logged[summaries.defer], ["judgeDisposition", "judgeReason", "followUpDraft", "followUpIssueNumber"]), {
    judgeDisposition: "defer", judgeReason: "belongs to a later change", followUpDraft: { title: "Add a doc comment", body: "value.mjs" }, followUpIssueNumber: PR,
  });
  assert.deepEqual(pick(logged[summaries.evidence], ["judgeDisposition", "judgeReason", "remedyKind", "failOpen"]), {
    judgeDisposition: "act", judgeReason: "a run record is enough", remedyKind: "evidence_only", failOpen: true,
  });
  assert.equal(logged[summaries.human].pendingHumanDecision, true);
  const posted = JSON.stringify(r.github.read().writes);
  assert.match(posted, /judge: _`defer`_ \(follow-up 7\) - belongs to a later change/);
  assert.match(posted, /judge: act - a run record is enough \(evidence only, no file change/);
  // The posted text renders no followUpDraft, failOpen or pendingHumanDecision.

  // `resurfaces` needs a closed prior round: the same finding comes back at the next head.
  writeFileSync(path.join(r.work, "NOTES.md"), "value.mjs exports 2 on purpose.\n");
  const head = commitAndPush(r, "fix");
  r.github.update((state) => state.pr.files.push({ path: "NOTES.md", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+value.mjs exports 2 on purpose." }));
  const { next } = regate(r, GATE, r.head, head, { correctness: [found(summaries.act, "high")] });
  const { fingerprint } = logged[summaries.act];
  const second = judgeAndPost(next, () => ({ ...ACT, disposition: { ...ACT.disposition, resurfaces: fingerprint } }));
  assert.equal(bySummary(second.log.path)[summaries.act].resurfaces, fingerprint);
}, 240_000);

describe("gate round through the real commands", () => {
  // Each later scenario starts where the one before it ended.
  let acted;
  let drafted;
  let approving;
  let reviewed;
  let gated;
  const writeTypes = (r, from) => r.github.read().writes.slice(from).map((write) => write.type);

  test("a clean draft round posts a clean verdict", () => {
    const r = reviewRound(createWorld("clean"));
    assert.equal(r.consolidated.overallVerdict, "clean");
    assert.equal(r.judgeEmit.judgeSkipped?.reason, "no_findings");
    postVerdict(r);

    const { writes } = r.github.read();
    assert.deepEqual(writes.map((w) => w.type), ["review"]);
    assert.match(writes[0].body, /\*\*Verdict:\*\* clean/);
    const state = draftGateState(r);
    assert.equal(state.draftGate.verdict, "clean");
    assert.equal(state.draftGate.headSha, HEAD);
    assert.equal(state.error, "Pre-merge gate evidence check failed: missing visible clean current-head pre_approval_gate comment");
  }, 120_000);

  test("a draft round with one act finding reaches the fixer order", () => {
    assert.deepEqual(Object.keys(EVERY_FIELD).sort(), [...FINDING_FIELD_NAMES].sort());
    const r = reviewRound(createWorld("act"), { findings: { correctness: [EVERY_FIELD] } });
    assert.equal(r.consolidated.severityCounts.high, 1);
    const fromReviewer = { severity: "high", angle: "correctness", summary: EVERY_FIELD.summary, recommendation: "export 1", failingCase: "the value is 2", defectKey: "AC1", files: ["value.mjs"], line: 1 };
    assert.deepEqual(readJson(r.ledger).findings, [{ ...fromReviewer, disposition: "unjudged", clusterId: 0 }]);
    const { passed, actList, log } = judgeAndPost(r);
    assert.equal(passed.counts.act, 1);
    const judged = { judgeDisposition: "act", judgeRationale: "ac:0", judgeCriterion: "ac:0", judgeTitle: "Wrong value", judgeDetail: "value.mjs exports 2.", judgeFix: "Export 1." };
    // The judge pass and the findings log keep what fan-in gave and add the judge's fields.
    for (const file of [path.join(r.fanin, "enriched-ledger.json"), log.path]) {
      const [finding] = readJson(file).findings;
      assert.deepEqual(Object.fromEntries(Object.keys({ ...fromReviewer, ...judged }).map((key) => [key, finding[key]])), { ...fromReviewer, ...judged }, file);
    }
    assert.match(r.github.read().writes[0].comments[0].body, /export 1[\s\S]*the value is 2/);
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
    acted = r;
  }, 120_000);

  test("a new head carries the angles that the fix does not touch", () => {
    const r = acted;
    // The fix touches no code, so only the angle with the finding and the always-run angles review it again.
    writeFileSync(path.join(r.work, "NOTES.md"), "value.mjs exports 2 on purpose.\n");
    const head = commitAndPush(r, "fix");
    r.github.update((state) => state.pr.files.push({ path: "NOTES.md", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+value.mjs exports 2 on purpose." }));
    const { carry, next } = regate(r, GATE, r.head, head);
    assert.ok(carry.carried.length > 0);
    assert.deepEqual(carry.carried.filter((entry) => next.reviewed.has(entry.angle)), []);
    assert.ok(next.reviewed.has("correctness"));
    assert.equal(next.consolidated.overallVerdict, "clean");
    const before = next.github.read().writes.length;
    postVerdict(next);

    // The clean post closes the thread of the finding that the round did not raise again.
    assert.deepEqual(writeTypes(next, before), ["review", "minimize", "reply", "resolve"]);
    assert.deepEqual(next.github.read().threads.map((thread) => thread.isResolved), [true]);
    const state = draftGateState(next);
    assert.equal(state.draftGate.verdict, "clean");
    assert.equal(state.draftGate.headSha, head);
    assert.equal(state.error, "Pre-merge gate evidence check failed: missing visible clean current-head pre_approval_gate comment");
    drafted = next;
  }, 120_000);

  test("a base merge and the ready flip keep the clean draft verdict", () => {
    const r = drafted;
    git(r.work, ["checkout", "-q", "main"]);
    writeFileSync(path.join(r.work, "other.mjs"), "export const other = 1;\n");
    git(r.work, ["add", "-A"]);
    git(r.work, ["commit", "-qm", "other work"]);
    git(r.work, ["push", "-q", "origin", "main"]);
    git(r.work, ["checkout", "-q", "feature"]);
    const before = r.github.read().writes.length;
    const refreshed = r.json("scripts/loop/refresh-pr-base.mjs", ["--repo", REPO, "--pr", String(PR)]);
    assert.equal(refreshed.pushed, true);
    assert.equal(refreshed.preMergeHead, r.head);
    assert.equal(refreshed.headSha, git(r.work, ["rev-parse", "HEAD"]));
    assert.notEqual(refreshed.headSha, r.head);

    r.run("scripts/github/ready-for-review.mjs", ["--repo", REPO, "--pr", String(PR)]);
    // The refresh records the carried head; then the flip.
    assert.deepEqual(writeTypes(r, before), ["comment", "ready"]);
    assert.ok(r.github.read().writes[before].body.includes(refreshed.headSha));
    assert.equal(r.github.read().pr.isDraft, false);
  }, 120_000);

  test("a pre_approval_gate round posts its act finding", () => {
    // Another finding than the draft one, which the poster would not post again.
    const r = reviewRound(drafted, { gate: "pre_approval_gate", findings: { holistic: [{ ...WRONG_VALUE[0], summary: "value.mjs has no doc comment", recommendation: "add one" }] } });
    const before = r.github.read().writes.length;
    const { passed } = judgeAndPost(r);
    assert.equal(passed.counts.act, 1);
    assert.deepEqual(writeTypes(r, before), ["review"]);
    assert.deepEqual(r.github.read().threads.map((thread) => thread.isResolved), [true, false]);
    approving = r;
  }, 120_000);

  test("a standalone review round lets the pre-approval check close the fixed finding", () => {
    const r = approving;
    r.run("scripts/github/convert-to-draft.mjs", ["--repo", REPO, "--pr", String(PR)]);
    writeFileSync(path.join(r.work, "value.mjs"), "export const value = 3;\n");
    const head = commitAndPush(r, "fix the value");
    // The ready flip needs a clean draft verdict at the current head.
    postVerdict(regate(r, GATE, drafted.head, head).next);
    const verify = ["--verify-pre-approval", "--repo", REPO, "--pr", String(PR), "--head-sha", head];
    const planned = r.json("scripts/github/close-gate-findings.mjs", verify);
    const review = reviewRound(r, { gate: "review", contextArgs: ["--verify-pre-approval", "--angles", JSON.stringify(planned.angles)] });
    const log = review.json("scripts/github/write-gate-findings-log.mjs", [...review.round, "--findings-file", review.ledger]);
    const before = r.github.read().writes.length;
    const closed = r.json("scripts/github/close-gate-findings.mjs", [...verify, "--ledger", log.path]);
    assert.deepEqual(closed, { ok: true, repo: REPO, pr: PR, headSha: head, angles: planned.angles, fixedActClosed: 1, unresolvedGateThreadCount: 0, unverified: [] });
    assert.deepEqual(writeTypes(r, before), ["reply", "resolve"]);
    assert.deepEqual(r.github.read().threads.map((thread) => thread.isResolved), [true, true]);
    reviewed = r;
  }, 120_000);

  const humanApproval = (id, commitId) => (state) => state.reviews.push({
    id, node_id: `PRR_${id}`, body: "", commit_id: commitId, state: "APPROVED", submitted_at: "2027-01-01T00:00:00Z",
    html_url: `${state.pr.url}#pullrequestreview-${id}`, user: { login: "human", type: "User" }, author_association: "OWNER",
  });
  const merge = (r, exit) => JSON.parse(r.run("scripts/github/merge-pr.mjs", ["--repo", REPO, "--pr", String(PR), "--human-approved-by", "human"], exit));

  test("a merge without a fresh human approval is refused", () => {
    const r = reviewed;
    r.run("scripts/github/ready-for-review.mjs", ["--repo", REPO, "--pr", String(PR)]);
    postVerdict(regate(r, "pre_approval_gate", approving.head, git(r.work, ["rev-parse", "HEAD"])).next);
    // An approval of an older head does not count.
    r.github.update(humanApproval(98, approving.head));
    const before = r.github.read().writes.length;
    const refused = merge(r, 1);
    assert.equal(refused.merged, false);
    assert.deepEqual(refused.failures.map((failure) => failure.precondition), ["merge_approval"]);
    assert.deepEqual(writeTypes(r, before), []);
    gated = r;
  }, 120_000);

  test("a merge with a human approval of the head is done", () => {
    const r = gated;
    const head = git(r.work, ["rev-parse", "HEAD"]);
    r.github.update(humanApproval(99, head));
    const before = r.github.read().writes.length;
    const merged = merge(r, 0);
    assert.deepEqual([merged.merged, merged.approvalVia, merged.headSha], [true, "approved_review", head]);
    // The merge itself and the record comment that follows it.
    assert.deepEqual(writeTypes(r, before), ["merge", "comment"]);
    assert.equal(r.github.read().pr.state, "MERGED");
  }, 120_000);
});
