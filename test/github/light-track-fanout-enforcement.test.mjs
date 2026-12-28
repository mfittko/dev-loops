// The light-track grant at the post-time and merge-time boundaries (GATE-EXEC-PROPORTIONALITY): an over-threshold inline verdict is accepted
// with a verified grant and every floor still applies. Real git fixtures, a stub `gh` runner and a temp approval directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { buildLightTrackComment, buildLightTrackQuestion, extractYesAnswer, writeApprovalRecord } from "@dev-loops/core/github/ask-merge-approval";
import { buildFanoutEnforcement, buildPreMergeGateCheck, evaluateInlineFanoutMode } from "../../scripts/github/detect-checkpoint-evidence.mjs";
import { enforcePostTimeFanoutMode } from "../../scripts/github/upsert-checkpoint-verdict.mjs";
import { readLightTrack } from "../../scripts/github/_gate-light-track-grant.mjs";
import { NO_APPROVAL_KEY_ENV } from "../_helpers.mjs";

const REPO = "owner/repo";
const PR = 17;
const cleanups = [];
afterEach(() => { for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = (prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); cleanups.push(dir); return dir; };

const devloops = ({ requireFanoutEvidence = true, size = "" } = {}) => `version: 1\ngates:\n  requireFanoutEvidence: ${requireFanoutEvidence}\n${size}localImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 100\n`;
const CSS = ["src/a.css", "src/b.css", "src/c.css"];

// A repo whose base has the config and one doc, and whose head adds `headFiles` (path -> content): over the 2-file cap when it adds three code files.
function repoFixture({ headFiles = Object.fromEntries(CSS.map((f) => [f, "a{color:red}\n"])), config = devloops() } = {}) {
  const dir = tmp("light-track-enforcement-");
  const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q"); g("config", "user.email", "t@t.t"); g("config", "user.name", "t"); g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, ".devloops"), config);
  fs.writeFileSync(path.join(dir, "base.md"), "base\n");
  g("add", "-A"); g("commit", "-qm", "base");
  const baseRef = g("rev-parse", "HEAD");
  const commit = (files, message = "head") => {
    for (const [file, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), content); }
    g("add", "-A"); g("commit", "-qm", message);
    return g("rev-parse", "HEAD");
  };
  return { dir, baseRef, commit, headSha: commit(headFiles) };
}

// The approval directory with an optional signed grant, and the PR facts the grant reader asks the stub `gh` for.
function approvalFixture() {
  const root = tmp("light-track-approvals-");
  const dir = path.join(root, ".config", "dev-loops", "merge-approvals");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  return { dir, env: { ...process.env, DEVLOOPS_APPROVAL_DIR: dir, DEVLOOPS_APPROVAL_TEST_MODE: "1" } };
}
const OPTIONS = [{ label: "Yes", description: "Approve the light track" }, { label: "No", description: "Do not approve" }];
function grant(env, { targetType = "issue", pr = 42 } = {}) {
  const text = buildLightTrackQuestion({ repo: REPO, targetType, pr });
  const q = { question: text, header: "Light track", options: OPTIONS, multiSelect: false };
  return writeApprovalRecord({ approval: extractYesAnswer({ tool_input: { questions: [q] }, tool_response: { questions: [q], answers: { [text]: "Yes" } } }, "lightTrack"), session: "s1" }, env);
}
const LINKED = { body: "", closingIssuesReferences: [{ number: 42, repository: { name: "repo", owner: { login: "owner" } } }], isCrossRepository: false };
function ghStub({ baseRef, labels = [], facts = LINKED, calls = [], comments = {} }) {
  return async (_command, args) => {
    calls.push(args.join(" "));
    const fields = args[args.indexOf("--json") + 1];
    if (args[0] === "pr" && fields === "baseRefOid,labels") return { code: 0, stdout: JSON.stringify({ baseRefOid: baseRef, labels }), stderr: "" };
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify(facts), stderr: "" };
    const found = comments[/issues\/(\d+)\/comments/u.exec(args.at(-1))?.[1]];
    if (found instanceof Error) return { code: 1, stdout: "", stderr: found.message };
    return { code: 0, stdout: JSON.stringify([found ?? []]), stderr: "" };
  };
}
const marker = (headSha) => ({ visible: true, headSha, executionMode: "inline_single_agent", inlineReason: "operator_light_track (issue #42)" });
const INACTIVE = { visible: false };

// Merge time: the descriptor the pre-merge check consumes, then its mode verdict for the draft gate.
async function mergeCheck(fx, { readLightTrack: reader, hasFullLabel = false, baseRef = fx.baseRef, headSha = fx.headSha, config } = {}) {
  const { config: loaded } = await loadDevLoopConfig({ repoRoot: fx.dir });
  const enforcement = await buildFanoutEnforcement({
    repo: REPO, pr: PR, currentHeadSha: headSha, draftGateMarker: marker(headSha), preApprovalGateMarker: INACTIVE,
    config: config ?? loaded, cwd: fx.dir, hasFullLabel, baseRef, readLightTrack: reader,
  });
  return { enforcement, failure: enforcement.required ? evaluateInlineFanoutMode(enforcement.gates[0], enforcement) : null };
}
// Post time: the seam upsert-checkpoint-verdict.mjs calls before it posts an inline verdict.
async function postCheck(fx, { env, labels = [], baseRef = fx.baseRef, headSha = fx.headSha, calls = [], facts, baseRefName } = {}) {
  const { config } = await loadDevLoopConfig({ repoRoot: fx.dir });
  try {
    const enforcement = await enforcePostTimeFanoutMode(
      { repo: REPO, pr: PR, gate: "draft_gate", executionMode: "inline_single_agent", inlineReason: "operator_light_track (issue #42)", headSha, config, baseRefName },
      { env, ghCommand: "gh", repoRoot: fx.dir, runChild: ghStub({ baseRef, labels, calls, facts }) },
    );
    return { enforcement, failure: null };
  } catch (error) {
    return { enforcement: null, failure: error.message };
  }
}
const granted = { granted: true, source: "issue #42", recovery: null };

test("merge time accepts an over-threshold inline verdict with a verified grant and records its source", async () => {
  const fx = repoFixture();
  const { enforcement, failure } = await mergeCheck(fx, { readLightTrack: async () => granted });
  assert.equal(failure, null);
  assert.deepEqual([enforcement.gates[0].scopeUnderThreshold, enforcement.gates[0].lightTrack.source], [true, "issue #42"]);
  const check = buildPreMergeGateCheck({
    currentHeadSha: fx.headSha,
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: fx.headSha, sizeOutcome: "pass", sizeTouchesT1: false },
  }, 0, null, { ...enforcement, gates: enforcement.gates });
  assert.equal(check.failures.some((entry) => /inline gate verdicts are not accepted/.test(entry)), false, JSON.stringify(check.failures));
});

test("merge time refuses the same verdict without a grant and prints the recovery", async () => {
  const fx = repoFixture();
  const recovery = "ask the light-track question again for issue #42";
  const { enforcement, failure } = await mergeCheck(fx, { readLightTrack: async () => ({ granted: false, source: null, recovery }) });
  assert.equal(enforcement.gates[0].scopeUnderThreshold, false);
  assert.match(failure, /inline gate verdicts are not accepted\. Recovery: ask the light-track question again for issue #42\.$/);
  assert.match((await mergeCheck(fx, {})).failure, /inline gate verdicts are not accepted$/, "no reader, no grant, no recovery text");
});

// Every floor still gives full_fanout with a grant, at both boundaries. Each variant adds to the three over-threshold code files.
// A floor that a grant cannot lift is reported as itself: the merge-time test asserts the grant is never read for it.
const FLOORS = [
  ["a risk-path touch", { headFiles: { ...Object.fromEntries(CSS.map((f) => [f, "a{}\n"])), "scripts/loop/some-gate-helper.mjs": "export const x = 1;\n" } }],
  ["a config-source touch", { headFiles: { ...Object.fromEntries(CSS.map((f) => [f, "a{}\n"])), ".devloops": `${devloops()}# changed\n` } }],
  ["an escalate size outcome", { config: devloops({ size: "  size:\n    absoluteHardLoc: 1\n" }) }],
  ["a block size outcome", { headFiles: { ...Object.fromEntries(CSS.map((f) => [f, "a{}\n"])), "notes/readme.md": "x\n" }, config: devloops({ size: "  size:\n    tiers:\n      t1:\n        patterns:\n          - notes/readme.md\n        sliceHardLoc: 1000\n" }) }],
  ["a nonzero T1 slice", { config: devloops({ size: "  size:\n    tiers:\n      t1:\n        patterns:\n          - src/b.css\n        sliceHardLoc: 1000\n" }) }],
  ["an unclassified path", { headFiles: { ...Object.fromEntries(CSS.map((f) => [f, "a{}\n"])), "weird/thing.xyz": "x\n" } }],
];
for (const [floor, fixtureOptions] of FLOORS) {
  test(`merge time still refuses ${floor} with a verified grant`, async () => {
    const fx = repoFixture(fixtureOptions);
    let reads = 0;
    const { enforcement, failure } = await mergeCheck(fx, { readLightTrack: async () => { reads += 1; return granted; } });
    assert.equal(enforcement.gates[0].scopeUnderThreshold, false);
    assert.equal(reads, 0, "an over-threshold PR that another floor stops reads no grant");
    assert.match(failure, /inline gate verdicts are not accepted$/, "a PR that another floor stops gets no recovery text");
  });
  test(`post time still refuses ${floor} with a verified grant`, async () => {
    const fx = repoFixture(fixtureOptions);
    const approvals = approvalFixture();
    grant(approvals.env);
    const calls = [];
    const { failure } = await postCheck(fx, { env: approvals.env, calls });
    assert.match(failure, /Cannot post a inline_single_agent verdict for owner\/repo#17 draft_gate: .*inline gate verdicts are not accepted/);
    assert.equal(calls.some((c) => c.includes("closingIssuesReferences")), false, `an over-threshold PR that another floor stops reads no grant:\n${calls.join("\n")}`);
  });
}

test("merge time and post time still refuse with a grant and the gate:full label", async () => {
  const fx = repoFixture();
  assert.equal((await mergeCheck(fx, { readLightTrack: async () => granted, hasFullLabel: true })).enforcement.gates[0].scopeUnderThreshold, false);
  const approvals = approvalFixture();
  grant(approvals.env);
  assert.match((await postCheck(fx, { env: approvals.env, labels: [{ name: "gate:full" }] })).failure, /inline gate verdicts are not accepted/);
});

test("merge time and post time still refuse with a grant when the changed files are unavailable", async () => {
  const fx = repoFixture();
  const missing = "0".repeat(40);
  assert.equal((await mergeCheck(fx, { readLightTrack: async () => granted, baseRef: missing })).enforcement.gates[0].scopeUnderThreshold, false);
  const approvals = approvalFixture();
  grant(approvals.env);
  assert.match((await postCheck(fx, { env: approvals.env, baseRef: missing })).failure, /inline gate verdicts are not accepted/);
});

test("post time reads the size config at origin/<base>, so a fixed and fetched base config applies", async () => {
  // The broken base file is the defaults one: a broken .devloops at the head already fails the head angle layer.
  const fx = repoFixture();
  const g = (...args) => execFileSync("git", args, { cwd: fx.dir, encoding: "utf8" }).trim();
  g("checkout", "-q", "--detach", fx.baseRef);
  const brokenBase = fx.commit({ ".pi/dev-loop/defaults.yaml": "gates: [unclosed\n" }, "broken base config");
  const headSha = fx.commit({ "src/a.css": "a{}\n" });
  g("checkout", "-q", "--detach", brokenBase);
  fx.commit({ ".pi/dev-loop/defaults.yaml": "version: 1\n" }, "fix base config");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  g("checkout", "-q", "--detach", headSha);
  Object.assign(fx, { baseRef: brokenBase, headSha });
  assert.equal((await postCheck(fx, { env: NO_APPROVAL_KEY_ENV, baseRefName: "main" })).failure, null);
  assert.match((await postCheck(fx, { env: NO_APPROVAL_KEY_ENV })).failure, /inline gate verdicts are not accepted/);
});

test("post time names the fetch command when origin/<base> does not resolve", async () => {
  const fx = repoFixture();
  const { failure } = await postCheck(fx, { env: NO_APPROVAL_KEY_ENV, baseRefName: "main" });
  assert.match(failure, /inline gate verdicts are not accepted\. Cause: the base ref origin\/main does not resolve; run `git fetch origin main`/);
});

test("post time names the broken base config file and its recovery", async () => {
  const fx = repoFixture();
  const g = (...args) => execFileSync("git", args, { cwd: fx.dir, encoding: "utf8" }).trim();
  g("checkout", "-q", "--detach", fx.baseRef);
  fx.commit({ ".pi/dev-loop/defaults.yaml": "gates: [unclosed\n" }, "broken base config");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  g("checkout", "-q", "--detach", fx.headSha);
  const { failure } = await postCheck(fx, { env: NO_APPROVAL_KEY_ENV, baseRefName: "main" });
  assert.match(failure, /Cause: config errors present .*base config at origin\/main: defaults\.yaml[\s\S]*fix the file on the base branch, then run `git fetch origin main`/);
});

test("post time accepts the over-threshold inline verdict with a verified keyed grant on the linked issue", async () => {
  const fx = repoFixture();
  const approvals = approvalFixture();
  grant(approvals.env);
  const { enforcement, failure } = await postCheck(fx, { env: approvals.env });
  assert.equal(failure, null);
  assert.deepEqual([enforcement.gates[0].scopeUnderThreshold, enforcement.gates[0].lightTrack.source], [true, "issue #42"]);
});

test("post time refuses on a host without the key and for a grant on another issue, each with its recovery", async () => {
  const fx = repoFixture();
  const approvals = approvalFixture();
  assert.match((await postCheck(fx, { env: approvals.env })).failure, /Recovery: this host holds no light-track key/, "an empty approval directory holds no key");
  grant(approvals.env, { pr: 43 });
  assert.match((await postCheck(fx, { env: approvals.env })).failure, /Recovery: ask the light-track question for issue #42: "Approve light track for owner\/repo issue #42\?"/);
  assert.match((await postCheck(fx, { env: NO_APPROVAL_KEY_ENV })).failure, /Recovery: this host holds no light-track key/);
});

test("post time never takes the keyless audit comment: a host without the key runs the full track", async () => {
  const fx = repoFixture();
  const audit = [{ body: buildLightTrackComment({ repo: REPO, targetType: "issue", pr: 42 }), author_association: "OWNER", user: { login: "op" } }];
  const calls = [];
  const { failure } = await postCheck(fx, { env: NO_APPROVAL_KEY_ENV, calls });
  assert.match(failure, /holds no light-track key/);
  assert.equal(calls.some((c) => c.includes("comments")), false, JSON.stringify(audit));
});

test("post time accepts a grant on the PR itself when no issue is linked and a Refs line grant after the deferral flow", async () => {
  const fx = repoFixture();
  const approvals = approvalFixture();
  grant(approvals.env, { targetType: "PR", pr: PR });
  assert.equal((await postCheck(fx, { env: approvals.env, facts: { body: "", closingIssuesReferences: [], isCrossRepository: false } })).failure, null);
  const refsApprovals = approvalFixture();
  grant(refsApprovals.env);
  assert.equal((await postCheck(fx, { env: refsApprovals.env, facts: { body: "Refs #42 [slice: s2]", closingIssuesReferences: [], isCrossRepository: false } })).failure, null);
});

test("a fork PR takes the full gates even with a verified grant", async () => {
  const fx = repoFixture();
  const approvals = approvalFixture();
  grant(approvals.env);
  assert.match((await postCheck(fx, { env: approvals.env, facts: { ...LINKED, isCrossRepository: true } })).failure, /Recovery: a fork PR takes the full gates/);
});

test("a lost grant refuses at merge time, a new grant accepts the same verdict, and a later head keeps the grant and measures the floors again", async () => {
  const fx = repoFixture();
  const approvals = approvalFixture();
  const reader = (extra = {}) => () => readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: approvals.env, runChild: ghStub({ baseRef: fx.baseRef, ...extra }) });
  const { id } = grant(approvals.env);
  assert.equal((await mergeCheck(fx, { readLightTrack: reader() })).failure, null);
  fs.rmSync(path.join(approvals.dir, `${id}.json`));
  assert.match((await mergeCheck(fx, { readLightTrack: reader() })).failure, /Recovery: ask the light-track question again for issue #42/);
  grant(approvals.env);
  assert.equal((await mergeCheck(fx, { readLightTrack: reader() })).failure, null, "the same inline verdict, with no gate rerun");
  const laterHead = fx.commit({ "src/d.css": "a{}\n" }, "later push");
  assert.equal((await mergeCheck(fx, { readLightTrack: reader(), headSha: laterHead })).failure, null, "the grant has no head");
  const riskyHead = fx.commit({ "scripts/loop/some-gate-helper.mjs": "export const x = 1;\n" }, "risky push");
  assert.match((await mergeCheck(fx, { readLightTrack: reader(), headSha: riskyHead })).failure, /inline gate verdicts are not accepted$/);
});

// The keyless merge-time check: a trusted audit comment on the bound target, read completely, while every floor passes.
const audit = (targetType, pr, over = {}) => ({ body: buildLightTrackComment({ repo: REPO, targetType, pr }), author_association: "OWNER", user: { login: "op", type: "User" }, ...over });
const keyless = (fx, { prComments = [], comments = {} } = {}) => () => readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, runChild: ghStub({ baseRef: fx.baseRef, comments }), prComments });

test("the keyless merge-time check accepts a trusted audit comment on the issue or the PR while every floor passes", async () => {
  const fx = repoFixture();
  assert.equal((await mergeCheck(fx, { readLightTrack: keyless(fx, { comments: { 42: [audit("issue", 42)] } }) })).failure, null);
  assert.equal((await mergeCheck(fx, { readLightTrack: keyless(fx, { prComments: [audit("PR", PR)] }) })).failure, null);
});

test("the keyless merge-time check refuses without the comment, with an untrusted author and after a failed comment read", async () => {
  const fx = repoFixture();
  assert.match((await mergeCheck(fx, { readLightTrack: keyless(fx) })).failure, /Recovery: ask the light-track question again for issue #42/);
  assert.match((await mergeCheck(fx, { readLightTrack: keyless(fx, { comments: { 42: [audit("issue", 42, { author_association: "NONE" })] } }) })).failure, /Recovery: ask the light-track question again/);
  assert.match((await mergeCheck(fx, { readLightTrack: keyless(fx, { comments: { 42: new Error("HTTP 502") } }) })).failure, /could not be read completely/);
});

test("the keyless merge-time check refuses a bot-authored audit comment", async () => {
  const fx = repoFixture();
  const bot = audit("issue", 42, { user: { login: "gate-bot[bot]", type: "Bot" } });
  assert.match((await mergeCheck(fx, { readLightTrack: keyless(fx, { comments: { 42: [bot] } }) })).failure, /Recovery: ask the light-track question again/);
});

test("the keyless merge-time check still refuses a floor with the comment present", async () => {
  const fx = repoFixture(FLOORS[0][1]);
  assert.match((await mergeCheck(fx, { readLightTrack: keyless(fx, { comments: { 42: [audit("issue", 42)] } }) })).failure, /inline gate verdicts are not accepted$/);
});

test("an under-threshold PR and a PR stopped by another floor read no grant", async () => {
  let reads = 0;
  const reader = async () => { reads += 1; return granted; };
  const small = repoFixture({ headFiles: { "src/a.css": "a{}\n" } });
  assert.equal((await mergeCheck(small, { readLightTrack: reader })).failure, null);
  const risky = repoFixture({ headFiles: { "scripts/loop/some-gate-helper.mjs": "export const x = 1;\n" } });
  assert.match((await mergeCheck(risky, { readLightTrack: reader })).failure, /not accepted/);
  const approvals = approvalFixture();
  const calls = [];
  assert.equal((await postCheck(small, { env: approvals.env, calls })).failure, null);
  assert.equal(reads, 0);
  assert.equal(calls.some((c) => c.includes("closingIssuesReferences")), false, calls.join("\n"));
});

test("with requireFanoutEvidence off the check is unchanged and reads no grant", async () => {
  const fx = repoFixture({ config: devloops({ requireFanoutEvidence: false }) });
  let reads = 0;
  const { enforcement, failure } = await mergeCheck(fx, { readLightTrack: async () => { reads += 1; return granted; } });
  assert.deepEqual([enforcement.required, failure, reads], [false, null, 0]);
});
