// The per-PR light-track grant reader (GATE-EXEC-PROPORTIONALITY): target binding, the keyed reader and the keyless merge-time comment read.
// Fixtures and a stub `gh` runner only: no real repository, no real approval directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { buildLightTrackComment, buildLightTrackQuestion, extractYesLightTrack, writeApprovalRecord } from "@dev-loops/core/github/ask-merge-approval";
import { lightTrackTargets, readLightTrack } from "../../scripts/github/_gate-light-track-grant.mjs";
import { NO_APPROVAL_KEY_ENV } from "../_helpers.mjs";

const REPO = "example/fixture";
const PR = 7;
const ref = (number, repo = REPO) => ({ number, repository: { name: repo.split("/")[1], owner: { login: repo.split("/")[0] } } });
const prFacts = (over = {}) => ({ body: "", closingIssuesReferences: [], isCrossRepository: false, ...over });
const types = (facts) => lightTrackTargets(facts, REPO, PR).targets.map((t) => `${t.targetType} #${t.number}`);

test("a PR with one same-repo closing issue binds to that issue and to itself", () => {
  assert.deepEqual(types(prFacts({ closingIssuesReferences: [ref(42)] })), ["issue #42", "PR #7"]);
});

test("a PR with no closing reference binds to its lone Refs slice line after the deferral flow", () => {
  assert.deepEqual(types(prFacts({ body: "Objective\n\nRefs #42 [slice: s2]\n" })), ["issue #42", "PR #7"]);
});

test("a PR with no linked issue binds to itself only", () => {
  assert.deepEqual(types(prFacts({ body: "Objective only" })), ["PR #7"]);
});

test("two linked issues leave the PR itself as the only target", () => {
  assert.deepEqual(types(prFacts({ closingIssuesReferences: [ref(42), ref(43)] })), ["PR #7"]);
});

test("a closing reference to an issue in another repo leaves the PR itself as the only target", () => {
  assert.deepEqual(types(prFacts({ closingIssuesReferences: [ref(42, "other/repo")], body: "Refs #50 [slice: s1]" })), ["PR #7"]);
});

test("one same-repo and one cross-repo closing reference bind the same-repo issue", () => {
  assert.deepEqual(types(prFacts({ closingIssuesReferences: [ref(42), ref(50, "other/repo")] })), ["issue #42", "PR #7"]);
});

test("a fork PR has no target", () => {
  assert.deepEqual(lightTrackTargets(prFacts({ isCrossRepository: true, closingIssuesReferences: [ref(42)] }), REPO, PR), { fork: true, targets: [] });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "light-track-grant-"));
  const dir = path.join(root, ".config", "dev-loops", "merge-approvals");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  return { root, dir, env: { ...process.env, DEVLOOPS_APPROVAL_DIR: dir, DEVLOOPS_APPROVAL_TEST_MODE: "1" } };
}
const OPTIONS = [{ label: "Yes", description: "Approve the light track" }, { label: "No", description: "Do not approve" }];
function grant(env, { repo = REPO, targetType = "issue", pr = 42 } = {}) {
  const text = buildLightTrackQuestion({ repo, targetType, pr });
  const q = { question: text, header: "Light track", options: OPTIONS, multiSelect: false };
  const approval = extractYesLightTrack({ tool_input: { questions: [q] }, tool_response: { questions: [q], answers: { [text]: "Yes" } } });
  return writeApprovalRecord({ approval, session: "s1" }, env);
}
// A runChild stub: answers the PR view with `facts`, and each issue comment read with `comments[number]` (an Error value fails that read).
function runner(facts, comments = {}) {
  const calls = [];
  const runChild = async (_command, args) => {
    calls.push(args.join(" "));
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify(facts), stderr: "" };
    const number = /issues\/(\d+)\/comments/u.exec(args.at(-1))?.[1];
    const found = comments[number];
    if (found instanceof Error) return { code: 1, stdout: "", stderr: found.message };
    return { code: 0, stdout: JSON.stringify([found ?? []]), stderr: "" };
  };
  return { runChild, calls };
}
const read = (f, facts, boundary, extra = {}) => readLightTrack({ repo: REPO, pr: PR, boundary, env: f.env, ...runner(facts), ...extra });
const LINKED = prFacts({ closingIssuesReferences: [ref(42)] });

test("a keyed host reads a verified grant on the linked issue", async () => {
  const f = fixture();
  grant(f.env);
  assert.deepEqual(await read(f, LINKED, "dispatch"), { granted: true, source: "issue #42", recovery: null });
});

test("a keyed host reads a verified grant on the PR itself", async () => {
  const f = fixture();
  grant(f.env, { targetType: "PR", pr: PR });
  assert.deepEqual(await read(f, prFacts(), "post"), { granted: true, source: "PR #7", recovery: null });
});

test("a keyed host reads a grant on the issue after the deferral flow replaced Closes with Refs", async () => {
  const f = fixture();
  grant(f.env);
  assert.equal((await read(f, prFacts({ body: "Refs #42 [slice: s2]" }), "merge")).source, "issue #42");
});

for (const [title, over] of [
  ["another issue", { pr: 43 }],
  ["another PR", { targetType: "PR", pr: 8 }],
  ["another repo", { repo: "other/repo" }],
]) {
  test(`a grant for ${title} reads no grant and names the question to ask`, async () => {
    const f = fixture();
    grant(f.env, over);
    const result = await read(f, LINKED, "dispatch");
    assert.equal(result.granted, false);
    assert.match(result.recovery, /ask the light-track question for issue #42: "Approve light track for example\/fixture issue #42\?"/);
    assert.doesNotMatch(result.recovery, /again/);
  });
}

test("a record that does not verify reads no grant", async () => {
  const f = fixture();
  const { id } = grant(f.env);
  const file = path.join(f.dir, `${id}.json`);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Yes", "Yes "));
  const result = await read(f, LINKED, "dispatch");
  assert.equal(result.granted, false);
  assert.match(result.recovery, /ask the light-track question for issue #42/);
});

test("two linked issues and no grant on the PR name the PR question", async () => {
  const f = fixture();
  grant(f.env);
  const result = await read(f, prFacts({ closingIssuesReferences: [ref(42), ref(43)] }), "dispatch");
  assert.equal(result.granted, false);
  assert.match(result.recovery, /Approve light track for example\/fixture PR #7\?/);
});

test("a grant on the PR still counts when two issues are linked", async () => {
  const f = fixture();
  grant(f.env, { targetType: "PR", pr: PR });
  assert.equal((await read(f, prFacts({ closingIssuesReferences: [ref(42), ref(43)] }), "dispatch")).source, "PR #7");
});

test("a closing reference to an issue in another repo takes the PR question", async () => {
  const f = fixture();
  grant(f.env, { repo: "other/repo", pr: 42 });
  const result = await read(f, prFacts({ closingIssuesReferences: [ref(42, "other/repo")] }), "dispatch");
  assert.equal(result.granted, false);
  assert.match(result.recovery, /Approve light track for example\/fixture PR #7\?/);
});

test("a fork PR reads no grant and is told it takes the full gates", async () => {
  const f = fixture();
  grant(f.env);
  const result = await read(f, prFacts({ isCrossRepository: true, closingIssuesReferences: [ref(42)] }), "merge");
  assert.deepEqual([result.granted, result.source], [false, null]);
  assert.match(result.recovery, /fork PR takes the full gates/);
});

test("a host without the key reads no grant at dispatch and post time and names the recovery", async () => {
  for (const boundary of ["dispatch", "post"]) {
    const result = await readLightTrack({ repo: REPO, pr: PR, boundary, env: NO_APPROVAL_KEY_ENV, ...runner(LINKED, { 42: [{ body: buildLightTrackComment({ repo: REPO, targetType: "issue", pr: 42 }), author_association: "OWNER", user: { login: "op" } }] }) });
    assert.equal(result.granted, false);
    assert.match(result.recovery, /holds no light-track key/);
  }
});

test("a keyed merge-time read without a grant names the question to ask again", async () => {
  const f = fixture();
  grant(f.env, { pr: 43 });
  const result = await read(f, LINKED, "merge");
  assert.equal(result.granted, false);
  assert.match(result.recovery, /ask the light-track question again for issue #42/);
});

test("a keyed host ignores an audit comment: only a verified record grants", async () => {
  const f = fixture();
  grant(f.env, { pr: 43 });
  const prComments = [{ body: buildLightTrackComment({ repo: REPO, targetType: "PR", pr: PR }), author_association: "OWNER", user: { login: "op" } }];
  assert.equal((await read(f, prFacts(), "merge", { prComments })).granted, false);
});

test("the ask-again text names the Claude Code session route for Pi and Codex, for the issue and the PR target, and no grant command", async () => {
  const route = "On Pi or Codex, on a host that holds the approval key, the operator answers that filled question in a Claude Code session with the dev-loops hooks on the same host and account, and the lane then reruns the refused step";
  for (const [facts, question] of [[LINKED, "Approve light track for example/fixture issue #42?"], [prFacts(), "Approve light track for example/fixture PR #7?"]]) {
    const f = fixture();
    grant(f.env, { pr: 43 }); // creates the key; grants neither target
    const { recovery } = await read(f, facts, "dispatch");
    assert.ok(recovery.includes(`"${question}" (options Yes and No, under Claude Code). ${route}`), recovery);
    assert.ok(recovery.endsWith(route), recovery);
    assert.doesNotMatch(recovery, /--grant|hook-commit-proposal|decision record/);
  }
});

test("an unusable key fails closed with the key recovery", async () => {
  const f = fixture();
  grant(f.env);
  fs.chmodSync(path.join(f.dir, ".key"), 0o644);
  const result = await read(f, LINKED, "merge");
  assert.equal(result.granted, false);
  assert.match(result.recovery, /Recovery: the approval key or directory is unusable/);
});

const audit = (targetType, pr, over = {}) => ({ body: buildLightTrackComment({ repo: REPO, targetType, pr }), author_association: "OWNER", user: { login: "op", type: "User" }, ...over });

test("the keyless merge-time read accepts a trusted audit comment on the PR", async () => {
  const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, ...runner(prFacts()), prComments: [audit("PR", PR)] });
  assert.deepEqual(result, { granted: true, source: "PR #7", recovery: null });
});

test("the keyless merge-time read accepts a trusted audit comment on the linked issue", async () => {
  const { runChild, calls } = runner(LINKED, { 42: [audit("issue", 42)] });
  const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, runChild, prComments: [] });
  assert.equal(result.source, "issue #42");
  assert.ok(calls.some((c) => c.includes("repos/example/fixture/issues/42/comments?per_page=100") && c.includes("--paginate") && c.includes("--slurp")));
});

for (const [title, comment] of [
  ["an untrusted author", audit("issue", 42, { author_association: "NONE" })],
  ["a contributor without maintainer association", audit("issue", 42, { author_association: "CONTRIBUTOR" })],
  ["a maintainer-association bot", audit("issue", 42, { user: { login: "gate-bot[bot]", type: "Bot" } })],
  ["another target", audit("issue", 43)],
  ["another repo", { ...audit("issue", 42), body: buildLightTrackComment({ repo: "other/repo", targetType: "issue", pr: 42 }) }],
  ["a body with the line but no marker", { ...audit("issue", 42), body: "approve light-track example/fixture issue #42" }],
  ["a body with extra text", { ...audit("issue", 42), body: `${audit("issue", 42).body}\nand more` }],
]) {
  test(`the keyless merge-time read refuses ${title}`, async () => {
    const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, ...runner(LINKED, { 42: [comment] }), prComments: [] });
    assert.equal(result.granted, false);
    assert.match(result.recovery, /ask the light-track question again for issue #42/);
  });
}

test("the keyless merge-time read matches the repo case-insensitively and tolerates CRLF line ends", async () => {
  const body = buildLightTrackComment({ repo: "Example/Fixture", targetType: "PR", pr: PR }).replace("\n", "\r\n");
  const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, ...runner(prFacts()), prComments: [audit("PR", PR, { body })] });
  assert.equal(result.granted, true);
});

test("a failed comment read gives no grant and names the failed read", async () => {
  const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, ...runner(LINKED, { 42: new Error("HTTP 502") }), prComments: [] });
  assert.equal(result.granted, false);
  assert.match(result.recovery, /could not be read completely \(.*HTTP 502.*\)/);
});

test("a failed PR facts read gives no grant and names the failed read", async () => {
  const runChild = async () => ({ code: 1, stdout: "", stderr: "HTTP 500" });
  const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, runChild });
  assert.equal(result.granted, false);
  assert.match(result.recovery, /PR facts for the light-track grant could not be read/);
});

for (const boundary of ["dispatch", "post"]) {
  test(`a keyless ${boundary} call names the missing key and runs no gh call, even when the PR facts read would fail`, async () => {
    const calls = [];
    const runChild = async (_command, args) => { calls.push(args); return { code: 1, stdout: "", stderr: "HTTP 500" }; };
    const result = await readLightTrack({ repo: REPO, pr: PR, boundary, env: NO_APPROVAL_KEY_ENV, runChild });
    assert.equal(result.granted, false);
    assert.match(result.recovery, /this host holds no light-track key/);
    assert.deepEqual(calls, []);
  });
}

test("the keyless read of a fork PR refuses even with a trusted audit comment", async () => {
  const result = await readLightTrack({ repo: REPO, pr: PR, boundary: "merge", env: NO_APPROVAL_KEY_ENV, ...runner(prFacts({ isCrossRepository: true })), prComments: [audit("PR", PR)] });
  assert.equal(result.granted, false);
});
