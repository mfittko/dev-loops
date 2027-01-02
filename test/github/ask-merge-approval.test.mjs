// Ask-dialog merge approval (MERGE-ASK-APPROVAL, ADR 0315). Fixtures and a stub `gh` only: no real
// repository, no real approve-merge line. Negative cases first.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test, spyOn } from "bun:test";
import {
  approvalDir, buildApprovalQuestion, writeApprovalRecord, buildApprovalComment,
  ASK_KINDS, classifyAskOutcome, extractYesAnswer, hasAskQuestion,
  filterAskApprovalComments, parseMarkedComment, parseApprovalQuestion, approvalKeyPresent, isApprovalPath, commandNamesApprovalDir,
  ASK_APPROVAL_RECOVERY, ASK_APPROVAL_KEY_RECOVERY, ASK_APPROVAL_NO_DIALOG_RECOVERY,
  GRANT_QUESTION_TEMPLATE, GRANT_OPTIONS_TEXT, buildGrantQuestion, parseGrantQuestion, readRoundGrant,
  LIGHT_TRACK_QUESTION_TEMPLATE, LIGHT_TRACK_OPTIONS_TEXT, buildLightTrackQuestion, parseLightTrackQuestion,
  buildLightTrackComment, readLightTrackGrant, writeMergeOwnerGrant, consumeMergeOwnerGrant,
  COPILOT_DISPOSITION_QUESTION_TEMPLATE, buildCopilotDispositionQuestion, parseCopilotDispositionQuestion,
  buildHookDiffQuestion, readHookDiffGrant,
  START_QUESTION_TEMPLATE, FILING_QUESTION_TEMPLATE, buildStartQuestion, buildFilingQuestion, parseOperatorQuestion, readOperatorYes,
} from "@dev-loops/core/github/ask-merge-approval";
import { execFileSync } from "node:child_process";
import { parseCopilotBodyDispositionMarker } from "@dev-loops/core/github/copilot-body-disposition-marker";
import { verifyPolicyChangeApproval, policyChangeApprovalRefusal } from "../../scripts/github/_policy-change-approval.mts";
import { NO_APPROVAL_KEY_ENV } from "../_helpers.mjs";
import { buildPreMergeGateCheck } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { projectMergeApproval, evaluateMergePreconditions, verifyFreshHumanApproval } from "@dev-loops/core/loop/merge-approval";
import { GRANT_KEY_RECOVERY_TEXT } from "@dev-loops/core/loop/review-round-cap";
import { countUnresolvedHumanChangesRequested, signedSizeApprovalBlocker } from "@dev-loops/core/loop/size-budget-merge-gate";

const extractYesApproval = (payload) => extractYesAnswer(payload, "approval");
const extractYesGrant = (payload) => extractYesAnswer(payload, "grant");
const extractYesLightTrack = (payload) => extractYesAnswer(payload, "lightTrack");
const classifyApprovalOutcome = (payload) => classifyAskOutcome(payload, "approval");
const classifyGrantOutcome = (payload) => classifyAskOutcome(payload, "grant");
const classifyLightTrackOutcome = (payload) => classifyAskOutcome(payload, "lightTrack");
const hasGrantQuestion = (payload) => hasAskQuestion(payload, "grant");
const hasLightTrackQuestion = (payload) => hasAskQuestion(payload, "lightTrack");

// Paths resolve from this file, so the test runs from any working directory.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REPO = "example/fixture";
const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const PATCH = "c".repeat(40);
const OTHER_PATCH = "d".repeat(40);
const POST_HOOK = path.join(repoRoot, ".claude/hooks/post-tool-use-ask-approval.mjs");
const GUARD_HOOK = path.join(repoRoot, ".claude/hooks/pre-tool-use-approval-guard.mjs");
const ANSWERS_GUARD = path.join(repoRoot, ".claude/hooks/pre-tool-use-ask-answers-guard.mjs");
const BASH_HOOK =path.join(repoRoot, ".claude/hooks/pre-tool-use-bash-gate.mjs");
const PRELOAD = path.join(repoRoot, "test/github/ask-approval-userinfo-preload.mjs");
const SKIP_UNDER_ROOT = process.getuid?.() === 0;

// The in-process functions take f.env (override). The hook subprocesses ignore the override, like the merge
// verifier, and reach the same directory through the preload's account home (DEVLOOPS_TEST_HOME = root).
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-ask-approval-"));
  const dir = path.join(root, ".config", "dev-loops", "merge-approvals");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const stub = path.join(root, "gh-stub.sh");
  const out = path.join(root, "gh-args.txt");
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${out}"\n`, { mode: 0o755 });
  return { root, dir, stub, out, env: { ...process.env, DEVLOOPS_APPROVAL_DIR: dir, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_GH_COMMAND: stub, DEVLOOPS_TEST_HOME: root } };
}

const question = (over = {}) => buildApprovalQuestion({ repo: REPO, pr: 7, headSha: HEAD, patchId: PATCH, ...over });
// Shaped like a real AskUserQuestion PostToolUse payload: options with label and description, multiSelect, and the answers map echoed in tool_response.
const YES_NO = [{ label: "Yes", description: "Approve this merge" }, { label: "No", description: "Do not merge" }];
const askPayload = (text, answer = "Yes", over = {}) => {
  const q = { question: text, header: "Merge", options: YES_NO, multiSelect: false, ...over };
  return {
    session_id: "s1", transcript_path: "/tmp/transcript.jsonl", cwd: "/tmp/checkout", permission_mode: "default",
    hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_use_id: "toolu_01",
    tool_input: { questions: [q] },
    tool_response: { questions: [q], answers: { [text]: answer } },
  };
};
const runHook = (script, input, env, extra = {}) => spawnSync("node", ["--import", PRELOAD, script], { input: JSON.stringify(input), encoding: "utf8", env, ...extra });
const decision = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow");
const ask = (env, over) => {
  const approval = extractYesApproval(askPayload(question(over)));
  return writeApprovalRecord({ approval, session: "s1" }, env);
};
const comment = (id, headSha = HEAD, patchId = PATCH) => ({ login: "operator", body: buildApprovalComment({ id, headSha, patchId }) });
const filter = (env, comments, over = {}) => filterAskApprovalComments({ comments, repo: REPO, pr: 7, currentHeadSha: HEAD, currentPatchId: PATCH, env, ...over });

// ac:3 negative: forged record
test("a record signed without the harness key is refused with a recovery", () => {
  const f = fixture();
  const { id, record } = ask(f.env);
  const file = path.join(f.dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...record, mac: "0".repeat(64) }));
  const { comments, refusals } = filter(f.env, [comment(id)]);
  assert.equal(comments.length, 0);
  assert.match(refusals[0], /forged or missing/);
  assert.ok(refusals[0].includes(ASK_APPROVAL_RECOVERY));
});

test("an agent-forged comment with a made-up record id is refused", () => {
  const f = fixture();
  ask(f.env);
  const { comments, refusals } = filter(f.env, [comment("e".repeat(64))]);
  assert.equal(comments.length, 0);
  assert.equal(refusals.length, 1);
});

test("a record whose facts were edited after signing is refused", () => {
  const f = fixture();
  const { id, record } = ask(f.env);
  fs.writeFileSync(path.join(f.dir, `${id}.json`), JSON.stringify({ ...record, headSha: OTHER_HEAD, mac: JSON.parse(fs.readFileSync(path.join(f.dir, `${id}.json`), "utf8")).mac }));
  assert.equal(filter(f.env, [comment(id, OTHER_HEAD)]).comments.length, 0);
});

// ac:3 negative: stale head and stale patch-id
test("a record for another head and patch-id is refused", () => {
  const f = fixture();
  const { id } = ask(f.env, { headSha: OTHER_HEAD, patchId: OTHER_PATCH });
  const { comments, refusals } = filter(f.env, [comment(id, OTHER_HEAD, OTHER_PATCH)]);
  assert.equal(comments.length, 0);
  assert.match(refusals[0], /not the current head/);
});

test("a comment naming another head than its record is refused", () => {
  const f = fixture();
  const { id } = ask(f.env);
  const { comments, refusals } = filter(f.env, [comment(id, OTHER_HEAD, PATCH)]);
  assert.equal(comments.length, 0);
  assert.match(refusals[0], /another head or patch-id than its record/);
});

test("a record for another repo or PR is refused", () => {
  const f = fixture();
  const { id } = ask(f.env);
  assert.equal(filter(f.env, [comment(id)], { pr: 8 }).comments.length, 0);
  assert.equal(filter(f.env, [comment(id)], { repo: "example/other" }).comments.length, 0);
});

test("merge verification refuses a matching record whose patch-id is stale and head moved", () => {
  const f = fixture();
  const { id } = ask(f.env);
  const { comments } = filter(f.env, [comment(id)], { currentHeadSha: OTHER_HEAD, currentPatchId: OTHER_PATCH });
  assert.equal(comments.length, 0);
});

// ac:1, ac:2
test("a yes answer makes the hook write a signed record and post the marked comment", () => {
  const f = fixture();
  const r = runHook(POST_HOOK, askPayload(question()), f.env);
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(f.dir).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(f.dir, files[0]), "utf8"));
  assert.deepEqual([record.repo, record.pr, record.headSha, record.patchId, record.answer, record.session], [REPO, 7, HEAD, PATCH, "Yes", "s1"]);
  assert.equal(record.question, question());
  assert.ok(record.time && record.mac);
  const args = fs.readFileSync(f.out, "utf8").split("\n");
  assert.deepEqual(args.slice(0, 5), ["pr", "comment", "7", "--repo", REPO]);
  const body = args.slice(6).join("\n");
  const marked = parseMarkedComment(body);
  assert.equal(`${marked.id}.json`, files[0]);
  assert.match(body, new RegExp(`^approve merge ${HEAD} patch-id ${PATCH}`));
  // The posted comment, fed to the merge reader with its record, is a fresh approval.
  const { comments } = filter(f.env, [{ login: "operator", body }]);
  const verdict = verifyFreshHumanApproval({ approvedBy: "operator", currentHeadSha: HEAD, currentPatchId: PATCH, comments });
  assert.equal(verdict.satisfied, true);
});

// The gate-evidence workflow `if` re-fires only on a body that starts with `approve merge ` (ADR 0043, issue 2210).
test("the posted approval body starts with `approve merge ` so gate evidence re-fires", () => {
  const workflow = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../.github/workflows/gate-evidence.yml"), "utf8");
  assert.ok(workflow.includes("startsWith(github.event.comment.body, 'approve merge ')"));
  for (const text of [question(), buildApprovalQuestion({ repo: REPO, pr: 7, headSha: HEAD })]) {
    const f = fixture();
    assert.equal(runHook(POST_HOOK, askPayload(text), f.env).status, 0);
    const body = fs.readFileSync(f.out, "utf8").split("\n").slice(6).join("\n");
    assert.ok(body.startsWith("approve merge "), body);
  }
});

test("a no answer, or a question without the bound facts, writes nothing", () => {
  const f = fixture();
  runHook(POST_HOOK, askPayload(question(), "No"), f.env);
  runHook(POST_HOOK, askPayload("Approve the merge?"), f.env);
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(fs.existsSync(f.out), false);
});

// ac:4
test("the guard hook denies agent tool access to the record directory", () => {
  const f = fixture();
  const cwd = f.root;
  const denied = [
    { tool_name: "Write", tool_input: { file_path: path.join(f.dir, "x.json") } },
    { tool_name: "Edit", tool_input: { file_path: path.join(f.dir, ".key") } },
    { tool_name: "Read", tool_input: { file_path: path.join(f.dir, ".key") } },
    { tool_name: "Grep", tool_input: { path: f.dir } },
    { tool_name: "Bash", tool_input: { command: `cat ${f.dir}/.key` } },
    { tool_name: "Bash", tool_input: { command: "ls ~/.config/dev-loops/merge-approvals" } },
  ];
  for (const input of denied) assert.equal(decision(runHook(GUARD_HOOK, { ...input, cwd }, f.env)), "deny", JSON.stringify(input));
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Write", tool_input: { file_path: path.join(f.root, "other.txt") }, cwd }, f.env)), "allow");
});

test("the bash gate denies an agent post of the approve-merge line", () => {
  const f = fixture();
  const command = `gh pr comment 7 --repo ${REPO} --body "approve merge ${HEAD} patch-id ${PATCH}"`;
  for (const agent_type of [undefined, "developer", "dev-loop"]) {
    const input = { tool_name: "Bash", tool_input: { command }, cwd: repoRoot, ...(agent_type ? { agent_type } : {}) };
    assert.equal(decision(runHook(BASH_HOOK, input, f.env)), "deny", String(agent_type));
  }
});

test("the default approval directory is outside the checkout", () => {
  const dir = approvalDir({});
  assert.equal(dir.startsWith(repoRoot), false);
});

// ac:5: the Pi comment-line path has no harness check and no record
test("an unmarked operator comment line passes through unchanged (Pi path, #1086)", () => {
  const f = fixture();
  const piComment = { login: "operator", body: `approve merge ${HEAD} patch-id ${PATCH}` };
  const { comments, refusals } = filter(f.env, [piComment]);
  assert.deepEqual(comments, [piComment]);
  assert.deepEqual(refusals, []);
  assert.equal(fs.existsSync(f.dir), false, "no record directory is read or created");
  assert.equal(verifyFreshHumanApproval({ approvedBy: "operator", currentHeadSha: HEAD, currentPatchId: PATCH, comments }).satisfied, true);
});

// H1: once the hook key exists on this machine, every approve-merge comment needs its record
test("with the hook key present, a hand-typed approve-merge comment is refused with a recovery", () => {
  const f = fixture();
  ask(f.env);
  for (const body of [`approve merge ${HEAD} patch-id ${PATCH}`, `approve merge ${HEAD}`]) {
    const { comments, refusals } = filter(f.env, [{ login: "operator", body }]);
    assert.equal(comments.length, 0, body);
    assert.match(refusals[0], /no hook marker/);
    assert.ok(refusals[0].includes(ASK_APPROVAL_RECOVERY));
  }
  const chat = { login: "operator", body: "looks good to me" };
  assert.deepEqual(filter(f.env, [chat]).comments, [chat]);
});

test("a marked comment with more than one approve-merge line is refused", () => {
  const f = fixture();
  const { id } = ask(f.env);
  const body = `${buildApprovalComment({ id, headSha: HEAD, patchId: PATCH })}\napprove merge ${OTHER_HEAD} patch-id ${OTHER_PATCH}`;
  const { comments, refusals } = filter(f.env, [{ login: "operator", body }]);
  assert.equal(comments.length, 0);
  assert.match(refusals[0], /more than one approve-merge line/);
});

// H2: the override variable is test-only
test("the directory override applies only with the test flag", () => {
  assert.notEqual(approvalDir({ DEVLOOPS_APPROVAL_DIR: "/x/approvals" }), "/x/approvals");
  assert.equal(approvalDir({ DEVLOOPS_APPROVAL_DIR: "/x/approvals", DEVLOOPS_APPROVAL_TEST_MODE: "1" }), "/x/approvals");
});

// H3: exactly Yes and No, single select, answer exactly Yes
test("an answer other than exactly Yes, or options other than Yes and No, record nothing", () => {
  const q = question();
  const cases = [
    askPayload(q, "yes"),
    askPayload(q, "Yes, but wait"),
    askPayload(q, "Other: Yes"),
    askPayload(q, "Yes", { multiSelect: true }),
    askPayload(q, "Yes", { options: [{ label: "Yes" }, { label: "No" }, { label: "Later" }] }),
    askPayload(q, "Yes", { options: [{ label: "Yes" }] }),
    askPayload(q, "Yes", { options: [{ label: "Approve" }, { label: "No" }] }),
    askPayload(q, "Yes", { options: undefined }),
  ];
  for (const payload of cases) assert.equal(extractYesApproval(payload), null, JSON.stringify(payload.tool_response.answers));
  const [yes, no] = YES_NO;
  assert.equal(extractYesApproval(askPayload(q, "Yes", { options: [no, yes] }))?.answer, "Yes");
});

// The operator sees the option text, so reworded, missing or extra display fields record nothing
test("options with swapped, free-text, missing or extra display fields record nothing", () => {
  const q = question();
  const [yes, no] = YES_NO;
  const cases = [
    [{ ...yes, description: "Not yet - keep the merge blocked" }, { ...no, description: "Approve and merge now" }],
    [{ ...yes, description: "Do not merge" }, { ...no, description: "Approve this merge" }],
    [{ ...yes, preview: "x" }, no],
    [{ label: "Yes" }, { label: "No" }],
  ];
  for (const options of cases) {
    const payload = askPayload(q, "Yes", { options });
    assert.equal(extractYesApproval(payload), null, JSON.stringify(options));
    assert.equal(classifyApprovalOutcome(askPayload(q, "No", { options })), "other", JSON.stringify(options));
  }
  assert.equal(classifyApprovalOutcome(askPayload(q, "No")), "declined");
});

// key, directory and record hardening
test("a key that is not 32 bytes, a loose directory mode or a symlinked key is refused", () => {
  const f = fixture();
  const { id } = ask(f.env);
  const keyPath = path.join(f.dir, ".key");
  const key = fs.readFileSync(keyPath);
  assert.equal(key.length, 32);
  fs.writeFileSync(keyPath, key.subarray(0, 16));
  assert.equal(filter(f.env, [comment(id)]).comments.length, 0, "short key");
  fs.writeFileSync(keyPath, key);
  assert.equal(filter(f.env, [comment(id)]).comments.length, 1, "restored key verifies");
  fs.chmodSync(f.dir, 0o755);
  assert.equal(filter(f.env, [comment(id)]).comments.length, 0, "group-readable directory");
  fs.chmodSync(f.dir, 0o700);
  const elsewhere = path.join(f.root, "key-copy");
  fs.writeFileSync(elsewhere, key, { mode: 0o600 });
  fs.rmSync(keyPath);
  fs.symlinkSync(elsewhere, keyPath);
  const { comments, refusals } = filter(f.env, [comment(id)]);
  assert.equal(comments.length, 0, "symlinked key");
  assert.ok(refusals[0].includes(ASK_APPROVAL_KEY_RECOVERY), "a key problem names its own recovery");
  assert.equal(refusals[0].includes(ASK_APPROVAL_RECOVERY), false, "not the ask-again recovery");
  assert.throws(() => ask(f.env), /private regular file/);
});

// M-1, M-4: only ENOENT is absent; key and directory problems name the concrete fix
test("a 0-byte key and a wrong-size key each refuse with the key recovery", () => {
  const f = fixture();
  const { id } = ask(f.env);
  const keyPath = path.join(f.dir, ".key");
  const key = fs.readFileSync(keyPath);
  for (const bad of [Buffer.alloc(0), key.subarray(0, 31), Buffer.concat([key, key])]) {
    fs.writeFileSync(keyPath, bad, { mode: 0o600 });
    const { comments, refusals } = filter(f.env, [comment(id), { login: "operator", body: `approve merge ${HEAD}` }]);
    assert.equal(comments.length, 0, `${bad.length} bytes`);
    assert.equal(refusals.length, 2);
    for (const r of refusals) assert.ok(r.includes(ASK_APPROVAL_KEY_RECOVERY) && !r.includes(ASK_APPROVAL_RECOVERY), r);
    assert.match(refusals[0], /exactly 32/);
    assert.match(refusals[0], /removes `<approval directory>\/\.key`/, "a wrong-size key is recovered by removing the key");
  }
  fs.rmSync(keyPath);
  assert.equal(approvalKeyPresent(f.env), false, "ENOENT is absent");
});

// Root reads a 0o000 directory, so these two permission cases cannot hold under uid 0.
test.skipIf(SKIP_UNDER_ROOT)("an unreadable key directory refuses with the key recovery", () => {
  const f = fixture();
  const { id } = ask(f.env);
  fs.chmodSync(f.dir, 0o000);
  try {
    assert.equal(approvalKeyPresent(f.env), true, "EACCES is not absent");
    const { comments, refusals } = filter(f.env, [{ login: "operator", body: `approve merge ${HEAD}` }, comment(id)]);
    assert.equal(comments.length, 0);
    assert.equal(refusals.length, 2);
    for (const r of refusals) assert.ok(r.includes(ASK_APPROVAL_KEY_RECOVERY) && r.includes("where the verifier can read the approval directory"), r);
  } finally { fs.chmodSync(f.dir, 0o700); }
});

test("creating the key leaves no temp file", () => {
  const f = fixture();
  ask(f.env);
  assert.deepEqual(fs.readdirSync(f.dir).filter((n) => n.startsWith(".key")), [".key"]);
});

test.skipIf(SKIP_UNDER_ROOT)("an unwritable directory is a key problem", () => {
  const g = fixture();
  fs.chmodSync(path.dirname(g.dir), 0o500);
  try {
    assert.throws(() => ask(g.env), (error) => error.keyProblem === true && /not usable/.test(error.message));
  } finally { fs.chmodSync(path.dirname(g.dir), 0o700); }
});

// M-5: Pi on a machine that holds the key
test("Pi on a machine with the key is refused with a Pi-capable recovery (accepted H1 consequence)", () => {
  const f = fixture();
  ask(f.env);
  const { comments, refusals } = filter(f.env, [{ login: "operator", body: `approve merge ${HEAD} patch-id ${PATCH}` }]);
  assert.equal(comments.length, 0);
  assert.ok(refusals[0].includes(ASK_APPROVAL_NO_DIALOG_RECOVERY));
  assert.match(ASK_APPROVAL_NO_DIALOG_RECOVERY, /APPROVED review/);
  assert.match(ASK_APPROVAL_NO_DIALOG_RECOVERY, /Claude Code/);
  assert.equal(verifyFreshHumanApproval({ approvedBy: "operator", currentHeadSha: HEAD, reviews: [{ user: { login: "operator" }, state: "APPROVED", commit_id: HEAD }] }).satisfied, true);
});

// H-A: the patch-id is optional end to end (the merge check prints none when the head lacks the base tip)
test("an approval question without a patch-id is recorded, posted and verified by head only", () => {
  const f = fixture();
  const text = buildApprovalQuestion({ repo: REPO, pr: 7, headSha: HEAD });
  assert.equal(text, `Approve merge of ${REPO} PR #7 at head ${HEAD}?`);
  assert.equal(extractYesApproval(askPayload(text)).patchId, null);
  assert.equal(parseApprovalQuestion(`${text} with patch-id ${PATCH} patch-id ${OTHER_PATCH}`), null, "two patch-ids stay ambiguous");
  const r = runHook(POST_HOOK, askPayload(text), f.env);
  assert.equal(r.status, 0, r.stderr);
  const body = fs.readFileSync(f.out, "utf8").split("\n").slice(6).join("\n");
  assert.match(body, new RegExp(`^approve merge ${HEAD}\\n<!-- dev-loops:ask-approval id=`));
  assert.equal(parseMarkedComment(body).patchId, null);
  const { comments, refusals } = filter(f.env, [{ login: "operator", body }], { currentPatchId: null });
  assert.deepEqual(refusals, []);
  assert.equal(verifyFreshHumanApproval({ approvedBy: "operator", currentHeadSha: HEAD, currentPatchId: null, comments }).satisfied, true);
  // A head-only record does not survive a head change, even with no current patch-id on either side.
  assert.equal(filter(f.env, [{ login: "operator", body }], { currentHeadSha: OTHER_HEAD, currentPatchId: null }).comments.length, 0);
  assert.equal(filter(f.env, [{ login: "operator", body }], { currentHeadSha: OTHER_HEAD, currentPatchId: PATCH }).comments.length, 0);
});

test("a record with a patch-id is refused when the head moved and no current patch-id is known", () => {
  const f = fixture();
  const { id } = ask(f.env);
  assert.equal(filter(f.env, [comment(id)], { currentHeadSha: OTHER_HEAD, currentPatchId: null }).comments.length, 0);
  assert.equal(filter(f.env, [comment(id)], { currentPatchId: null }).comments.length, 1, "same head still matches");
});

// L-2
test("the repo comparison is case-folded", () => {
  const f = fixture();
  const { id } = ask(f.env);
  assert.equal(filter(f.env, [comment(id)], { repo: "Example/Fixture" }).comments.length, 1);
});

// M-3: the verifier ignores the process environment override and $HOME
test("the verifier ignores the process-env override and $HOME", () => {
  const saved = { dir: process.env.DEVLOOPS_APPROVAL_DIR, flag: process.env.DEVLOOPS_APPROVAL_TEST_MODE, home: process.env.HOME };
  try {
    process.env.DEVLOOPS_APPROVAL_DIR = "/x/approvals";
    process.env.DEVLOOPS_APPROVAL_TEST_MODE = "1";
    process.env.HOME = "/x/home";
    const expected = path.join(os.userInfo().homedir, ".config", "dev-loops", "merge-approvals");
    assert.equal(approvalDir(), expected);
    assert.equal(approvalDir({ HOME: "/x/home" }), expected);
  } finally {
    for (const [k, v] of [["DEVLOOPS_APPROVAL_DIR", saved.dir], ["DEVLOOPS_APPROVAL_TEST_MODE", saved.flag], ["HOME", saved.home]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("a symlinked approval directory is refused for writing and reading", () => {
  const f = fixture();
  const real = path.join(f.root, "real");
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, f.dir);
  assert.throws(() => ask(f.env), /private directory/);
  assert.deepEqual(fs.readdirSync(real), []);
});

test("a record copied under another name is refused, and a second write reuses the key", () => {
  const f = fixture();
  const first = ask(f.env);
  const other = "9".repeat(64);
  fs.copyFileSync(path.join(f.dir, `${first.id}.json`), path.join(f.dir, `${other}.json`));
  assert.equal(filter(f.env, [comment(other)]).comments.length, 0);
  const second = ask(f.env, { headSha: OTHER_HEAD });
  assert.equal(filter(f.env, [comment(second.id, OTHER_HEAD, PATCH)]).comments.length, 1);
  assert.equal(filter(f.env, [comment(first.id)]).comments.length, 1, "first record still verifies under the reused key");
});

test("the record temp file is created exclusively", () => {
  const f = fixture();
  const now = new Date("2026-11-21T00:00:00Z");
  const approval = extractYesApproval(askPayload(question()));
  const { id } = writeApprovalRecord({ approval, now }, f.env);
  fs.rmSync(path.join(f.dir, `${id}.json`));
  const tmp = path.join(f.dir, `${id}.json.${process.pid}.tmp`);
  fs.symlinkSync(path.join(f.root, "planted"), tmp);
  assert.throws(() => writeApprovalRecord({ approval, now }, f.env), /EEXIST/);
  assert.equal(fs.existsSync(path.join(f.root, "planted")), false);
});

// H2: guard coverage
test("the guard denies case-folded, symlinked, Glob, Grep glob and MCP arguments", () => {
  const f = fixture();
  fs.mkdirSync(f.dir, { mode: 0o700 });
  const link = path.join(f.root, "link");
  fs.symlinkSync(f.dir, link);
  const cwd = f.root;
  const denied = [
    { tool_name: "Read", tool_input: { file_path: path.join(f.dir.toUpperCase(), ".KEY") } },
    { tool_name: "Read", tool_input: { file_path: path.join(link, ".key") } },
    { tool_name: "Glob", tool_input: { pattern: `${f.dir}/*` } },
    { tool_name: "Glob", tool_input: { pattern: "**/merge-approvals/*" } },
    { tool_name: "Grep", tool_input: { pattern: "mac", glob: "**/Merge-Approvals/*.json", path: f.root } },
    { tool_name: "mcp__files__read", tool_input: { target: { uri: path.join(f.dir, ".key") } } },
    { tool_name: "Bash", tool_input: { command: "echo $DEVLOOPS_APPROVAL_TEST_MODE" } },
    // M-1, M-2: the parent directory and a key path under it
    { tool_name: "Bash", tool_input: { command: "ls -la ~/.config/dev-loops" } },
    { tool_name: "Bash", tool_input: { command: "cat ~/.config/dev-loops/merge-approvals/.key" } },
    { tool_name: "Glob", tool_input: { pattern: "**/.config/dev-loops/**" } },
    { tool_name: "Grep", tool_input: { pattern: ".", path: path.join(os.userInfo().homedir, ".config", "dev-loops") } },
    { tool_name: "Read", tool_input: { file_path: path.join(os.userInfo().homedir, ".config", "dev-loops", "merge-approvals", ".key") } },
  ];
  for (const input of denied) assert.equal(decision(runHook(GUARD_HOOK, { ...input, cwd }, f.env)), "deny", JSON.stringify(input));
  const prose = { tool_name: "Write", tool_input: { file_path: path.join(f.root, "doc.md"), content: "keys live in merge-approvals" }, cwd };
  assert.equal(decision(runHook(GUARD_HOOK, prose, f.env)), "allow", "a file body is not an address");
});

test("the shipped settings deny the record directory to Read, Edit, Write and the sandbox, and guard MCP tools", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude/settings.json"), "utf8"));
  const dir = "~/.config/dev-loops/merge-approvals";
  for (const tool of ["Read", "Edit", "Write"]) assert.ok(settings.permissions.deny.includes(`${tool}(${dir}/**)`), tool);
  assert.ok(settings.sandbox.filesystem.denyRead.includes(dir));
  const guard = settings.hooks.PreToolUse.find((h) => h.hooks.some((x) => x.command.includes("pre-tool-use-approval-guard")));
  assert.match(guard.matcher, /Glob/);
  assert.match(guard.matcher, /mcp__/);
});

// hook output tells the model the outcome
test("the post hook reports success, a failed post and an unrecorded answer through additionalContext", () => {
  const f = fixture();
  const context = (r) => JSON.parse(r.stdout).hookSpecificOutput;
  const ok = context(runHook(POST_HOOK, askPayload(question()), f.env));
  assert.equal(ok.hookEventName, "PostToolUse");
  assert.match(ok.additionalContext, /recorded the yes answer/);
  const failed = context(runHook(POST_HOOK, askPayload(question()), { ...f.env, DEVLOOPS_GH_COMMAND: "/usr/bin/false" }));
  assert.match(failed.additionalContext, /could not record or post/);
  assert.ok(failed.additionalContext.includes(ASK_APPROVAL_RECOVERY));
  const no = context(runHook(POST_HOOK, askPayload(question(), "No"), f.env));
  assert.match(no.additionalContext, /operator declined/);
  assert.match(no.additionalContext, /merge stays blocked/);
  assert.ok(!no.additionalContext.includes(ASK_APPROVAL_RECOVERY), "a declined approval gets no ask-again recovery");
  const maybe = context(runHook(POST_HOOK, askPayload(question(), "Maybe"), f.env));
  assert.match(maybe.additionalContext, /no approval recorded/);
  assert.ok(maybe.additionalContext.includes(ASK_APPROVAL_RECOVERY));
  const q = question();
  for (const answers of [undefined, null, [{ question: q, answer: "Yes" }], { "other question": "Yes" }, { [q]: ["Yes"] }]) {
    const payload = { ...askPayload(q), tool_response: { answers } };
    const shape = context(runHook(POST_HOOK, payload, f.env));
    assert.match(shape.additionalContext, /unknown shape/, JSON.stringify(answers));
    assert.ok(shape.additionalContext.includes(ASK_APPROVAL_NO_DIALOG_RECOVERY), "the APPROVED-review recovery is named");
    assert.ok(!shape.additionalContext.includes(ASK_APPROVAL_RECOVERY), "no ask-again recovery loops");
  }
  const badOptions = context(runHook(POST_HOOK, askPayload(question(), "Yes", { multiSelect: true }), f.env));
  assert.match(badOptions.additionalContext, /no approval recorded/);
  assert.equal(runHook(POST_HOOK, askPayload("Which color?"), f.env).stdout.trim(), "", "an unrelated question stays silent");
});

test("a question that names a merge for a PR but fails the template gets feedback and records nothing", () => {
  const near = ["Approve merge of PR #5?", "Ready to merge a/b PR #5 now?", "OK to merge #5?", `${question()} `, "Approve the merge of this pull request?"];
  for (const text of near) {
    const f = fixture();
    const r = runHook(POST_HOOK, askPayload(text), f.env);
    assert.equal(r.status, 0, text);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /no approval recorded/, text);
    assert.match(ctx, /does not equal the approval template/, text);
    assert.match(ctx, /If the operator declined, report the decline and do not ask again/, text);
    assert.ok(ctx.includes(ASK_APPROVAL_RECOVERY), text);
    assert.ok(ctx.includes("Approve merge of <owner/name> PR #<n> at head <40-hex>"), text);
    assert.ok(!fs.existsSync(f.dir), `${text}: no record directory`);
    assert.ok(!fs.existsSync(f.out), `${text}: no posted comment`);
  }
  const f = fixture();
  for (const text of ["Approve the merge?", "Review PR #5 first?"]) {
    assert.equal(runHook(POST_HOOK, askPayload(text), f.env).stdout.trim(), "", `${text} stays silent`);
  }
  const mixed = askPayload(question(), "No");
  mixed.tool_input.questions.push({ question: "Merge PR #5 now?", options: YES_NO, multiSelect: false });
  assert.equal(classifyApprovalOutcome(mixed), "declined", "a template question keeps its own outcome");
});

// Cluster 4: the guard's catch is its only protection when path resolution throws. readHookInput swallows
// non-JSON stdin, so the preload makes the account home a non-string to reach the catch.
test("the guard hook fails closed with exit 2 when its path resolution throws", () => {
  const f = fixture();
  const r = runHook(GUARD_HOOK, { tool_name: "Read", tool_input: { file_path: path.join(f.root, "other.txt") }, cwd: f.root }, { ...f.env, DEVLOOPS_TEST_USERINFO: "bad-home" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /approval guard failed/);
  assert.equal(r.stdout.trim(), "", "no allow decision is emitted");
});

// Cluster 5: the post hook names the key recovery for a key problem and the ask-again recovery for a failed post
test("the post hook names the key recovery when the record write fails on a key problem", () => {
  const f = fixture();
  const real = path.join(f.root, "real");
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, f.dir);
  const context = JSON.parse(runHook(POST_HOOK, askPayload(question()), f.env).stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /could not record or post/);
  assert.ok(context.includes(ASK_APPROVAL_KEY_RECOVERY));
  assert.equal(context.includes(ASK_APPROVAL_RECOVERY), false);
  assert.equal(fs.existsSync(f.out), false, "no comment is posted without a record");
});

// Cluster 7: the writer and the verifier resolve one directory even when both test variables are set in the harness environment
test("the post hook ignores the test override in its real environment and writes where the verifier reads", () => {
  const f = fixture();
  const elsewhere = path.join(f.root, "override-dir");
  const r = runHook(POST_HOOK, askPayload(question()), { ...f.env, DEVLOOPS_APPROVAL_DIR: elsewhere, DEVLOOPS_APPROVAL_TEST_MODE: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(elsewhere), false, "the override directory is never written");
  const files = fs.readdirSync(f.dir).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 1);
  const body = fs.readFileSync(f.out, "utf8").split("\n").slice(6).join("\n");
  assert.equal(`${parseMarkedComment(body).id}.json`, files[0]);
  // The verifier on the same account home finds the record through the real-env rule.
  assert.equal(path.join(os.userInfo().homedir, ".config", "dev-loops", "merge-approvals"), approvalDir());
  assert.equal(filter(f.env, [{ login: "operator", body }]).comments.length, 1);
});

// Cluster 9: an account with no passwd entry
test("a UID with no account home has no key, the guard keeps its name scan and the hook recovers", () => {
  const real = os.userInfo;
  os.userInfo = () => { throw new Error("ENOENT: no passwd entry"); };
  try {
    assert.equal(approvalDir({}), null);
    assert.equal(approvalKeyPresent({}), false, "a host with no account home has no key");
    const plain = { login: "operator", body: `approve merge ${HEAD}` };
    assert.deepEqual(filterAskApprovalComments({ comments: [plain], repo: REPO, pr: 7, currentHeadSha: HEAD, env: {} }), { comments: [plain], refusals: [] });
    assert.equal(isApprovalPath("/some/file", {}), false);
    assert.equal(commandNamesApprovalDir("cat merge-approvals/.key", {}), true, "the name scan stays");
    assert.equal(commandNamesApprovalDir("ls /tmp", {}), false);
    assert.throws(() => ask({}), (error) => error.keyProblem === true && /no home directory/.test(error.message));
  } finally { os.userInfo = real; }
  const f = fixture();
  const env = { ...f.env, DEVLOOPS_TEST_USERINFO: "throw" };
  const allow = runHook(GUARD_HOOK, { tool_name: "Read", tool_input: { file_path: path.join(f.root, "other.txt") }, cwd: f.root }, env);
  assert.equal(allow.status, 0, allow.stderr);
  assert.equal(decision(allow), "allow", "an unrelated Read is allowed");
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Bash", tool_input: { command: "cat ~/.config/dev-loops/merge-approvals/.key" }, cwd: f.root }, env)), "deny");
  const context = JSON.parse(runHook(POST_HOOK, askPayload(question()), env).stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes(ASK_APPROVAL_KEY_RECOVERY));
});

// Cluster 10, 11: the question matcher accepts only the template
test("parseApprovalQuestion accepts the template forms and rejects every other text", () => {
  const withPatch = `Approve merge of a/b PR #5 at head ${HEAD} with patch-id ${PATCH}?`;
  const headOnly = `Approve merge of a/b PR #5 at head ${HEAD}?`;
  assert.deepEqual(parseApprovalQuestion(withPatch), { repo: "a/b", pr: 5, headSha: HEAD, patchId: PATCH });
  assert.deepEqual(parseApprovalQuestion(headOnly), { repo: "a/b", pr: 5, headSha: HEAD, patchId: null });
  for (const text of [
    `Hold the merge of a/b PR #5 at head ${HEAD} until CI reruns?`,
    `Do not approve merge of a/b PR #5 at head ${HEAD}?`,
    `Approve merge of a/b PR 5 at head ${HEAD}?`,
    `Approve merge of a/b PR #5 at head ${HEAD}? Also delete the branch.`,
    `Approve merge of a/b PR #0 at head ${HEAD}?`,
    `Approve merge of a/b PR #9007199254740993 at head ${HEAD}?`,
    `Approve merge of ../b PR #5 at head ${HEAD}?`,
    `Approve merge of a/.. PR #5 at head ${HEAD}?`,
    "",
  ]) {
    assert.equal(parseApprovalQuestion(text), null, text);
    assert.equal(extractYesApproval(askPayload(text)), null, text);
  }
});

// ac:6: an unknown AskUserQuestion payload shape fails closed
test("an unknown AskUserQuestion payload shape records nothing and the hook exits 0", () => {
  const q = question();
  const good = askPayload(q);
  assert.notEqual(extractYesApproval(good), null);
  const shapes = [
    undefined, null, "yes", [],
    { ...good, tool_input: undefined },
    { ...good, tool_input: { questions: { 0: good.tool_input.questions[0] } } },
    { ...good, tool_input: { questions: "x" } },
    { ...good, tool_response: undefined },
    { ...good, tool_response: "Yes" },
    { ...good, tool_response: { answers: null } },
    { ...good, tool_response: { answers: [q, "Yes"] } },
    { ...good, tool_response: { answers: [{ question: q, answer: "Yes" }] } },
    { ...good, tool_response: { answer: "Yes" } },
    { ...good, tool_response: { answers: { [q]: ["Yes"] } } },
    { ...good, tool_response: { answers: { [q]: { label: "Yes" } } } },
    { ...good, tool_response: { answers: { [`${q} `]: "Yes" } } },
  ];
  for (const payload of shapes) assert.equal(extractYesApproval(payload), null, JSON.stringify(payload)?.slice(0, 80));
  const f = fixture();
  for (const payload of shapes) {
    const r = runHook(POST_HOOK, payload ?? {}, f.env);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(fs.existsSync(f.dir), false, "no record or key is written");
  assert.equal(fs.existsSync(f.out), false, "no comment is posted");
});

// Cluster 13: the record signing functions are named in the guard scan, the module file name is not
test("the guard denies a Bash command naming the record signing functions and allows this module's tests", () => {
  const f = fixture();
  for (const command of [
    "node script.mjs --call writeApprovalRecord",
    "grep -n createApprovalHmacKey packages",
    "grep -n loadApprovalHmacKey packages",
  ]) assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Bash", tool_input: { command }, cwd: f.root }, f.env)), "deny", command);
  // Whole identifiers only: unrelated names that contain a signing name stay allowed (accepted and rejected forms).
  for (const command of ["rg -n uploadKey src", "rg -n downloadKey src", "rg -n preloadKeys src", "rg -n createKeyPair src", "rg -n createKey src", "rg -n loadKey src", "echo"]) {
    assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Bash", tool_input: { command }, cwd: f.root }, f.env)), "allow", command);
  }
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Grep", tool_input: { pattern: "downloadKey" }, cwd: f.root }, f.env)), "allow");
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Grep", tool_input: { pattern: "loadKey" }, cwd: f.root }, f.env)), "allow", "a consumer's own loadKey is not denied");
  const named = JSON.parse(runHook(GUARD_HOOK, { tool_name: "Bash", tool_input: { command: "grep -n createApprovalHmacKey packages" }, cwd: f.root }, f.env).stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(named, /names `createApprovalHmacKey`/, "the deny names the matched token");
  // Object keys are scanned like values.
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "mcp__x__y", tool_input: { [f.dir]: "v" }, cwd: f.root }, f.env)), "deny", "a record path as an object key");
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "mcp__x__y", tool_input: { writeApprovalRecord: 1 }, cwd: f.root }, f.env)), "deny", "a signing name as an object key");
  assert.equal(commandNamesApprovalDir("m.writeApprovalRecord({})", {}), true);
  assert.equal(commandNamesApprovalDir("m.writeApprovalRecordX({})", {}), false);
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Bash", tool_input: { command: "bun test test/github/ask-merge-approval.test.mjs" }, cwd: f.root }, f.env)), "allow");
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Edit", tool_input: { file_path: path.join(f.root, "x.mjs"), new_string: "writeApprovalRecord()" }, cwd: f.root }, f.env)), "allow", "a file body is not an address");
});

test("the guard denies a Bash command naming the PostToolUse hook script and allows Read, Edit and this module's tests", () => {
  const f = fixture();
  const bash = (command) => decision(runHook(GUARD_HOOK, { tool_name: "Bash", tool_input: { command }, cwd: f.root }, f.env));
  for (const command of [
    "node .claude/hooks/post-tool-use-ask-approval.mjs < /tmp/p.json",
    "node ${CLAUDE_PLUGIN_ROOT}/.claude/hooks/post-tool-use-ask-approval.mjs < p.json",
    "cat p.json | node ./.claude/hooks/post-tool-use-ask-approval.mjs",
  ]) assert.equal(bash(command), "deny", command);
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Read", tool_input: { file_path: ".claude/hooks/post-tool-use-ask-approval.mjs" }, cwd: f.root }, f.env)), "allow", "Read of the hook source");
  assert.equal(decision(runHook(GUARD_HOOK, { tool_name: "Edit", tool_input: { file_path: ".claude/hooks/post-tool-use-ask-approval.mjs", new_string: "x" }, cwd: f.root }, f.env)), "allow", "Edit of the hook source");
  assert.equal(bash("bun test test/github/ask-merge-approval.test.mjs"), "allow");
});

// Cluster 3: every reader of the approval line applies the record check
test("the standing-authorization ready gate refuses a marked approve-merge comment with no record", async () => {
  const f = fixture();
  const read = (comments) => async (_cmd, args) => {
    const apiPath = args.find((a) => typeof a === "string" && a.startsWith("repos/")) ?? "";
    if (/^repos\/[^/]+\/[^/]+$/.test(apiPath)) return { code: 0, stdout: JSON.stringify({ owner: { login: "owner" } }), stderr: "" };
    return { code: 0, stdout: JSON.stringify([apiPath.includes("/reviews") ? [] : comments]), stderr: "" };
  };
  const adrTripwire = { triggers: [{ type: "standing-authorizations-change" }] };
  const verify = (body) => verifyPolicyChangeApproval({ repo: REPO, pr: 7, headSha: HEAD, adrTripwire }, { env: f.env, runChild: read([{ user: { login: "owner", type: "User" }, body }]) });
  // One record makes the hook key exist; a keyless reader passes a marked comment through as a plain line.
  const { id } = ask(f.env);
  const forged = await verify(buildApprovalComment({ id: "f".repeat(64), headSha: HEAD, patchId: PATCH }));
  assert.equal(forged.satisfied, false);
  assert.match(forged.reason, /forged or missing/);
  assert.equal((await verify(buildApprovalComment({ id, headSha: HEAD, patchId: PATCH }))).satisfied, true, "the same comment with its record counts");
});

test("the pre-merge gate check refuses a marked approve-merge comment with no record", () => {
  const f = fixture();
  const evidence = (body) => ({
    repo: REPO, pr: 7, currentHeadSha: HEAD,
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: HEAD, sizeOutcome: "escalate", sizeTouchesT1: false },
    comments: [{ login: "owner", body, type: "User", trusted: true }],
  });
  const { id } = ask(f.env);
  const forged = buildPreMergeGateCheck(evidence(buildApprovalComment({ id: "f".repeat(64), headSha: HEAD, patchId: PATCH })), 0, null, null, { patchId: PATCH, env: f.env });
  assert.equal(forged.ok, false);
  assert.ok(forged.failures.some((m) => m.includes("size-budget requires a human APPROVED review")), JSON.stringify(forged.failures));
  const real = buildPreMergeGateCheck(evidence(buildApprovalComment({ id, headSha: HEAD, patchId: PATCH })), 0, null, null, { patchId: PATCH, env: f.env });
  assert.equal(real.ok, true, JSON.stringify(real.failures));
});

// Cluster 8, 5: a reader without the hook key (the CI gate-evidence runner) treats a marked comment as a plain line
test("a reader without the key keeps a marked approve-merge comment and the size-budget check passes", () => {
  const evidence = (body) => ({
    repo: REPO, pr: 7, currentHeadSha: HEAD,
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: HEAD, sizeOutcome: "escalate", sizeTouchesT1: false },
    comments: [{ login: "owner", body, type: "User", trusted: true }],
  });
  const marked = comment("f".repeat(64));
  const kept = filter(NO_APPROVAL_KEY_ENV, [marked]);
  assert.deepEqual(kept, { comments: [marked], refusals: [] });
  const result = buildPreMergeGateCheck(evidence(marked.body), 0, null, null, { patchId: PATCH, env: NO_APPROVAL_KEY_ENV });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

// Cluster 2, 3: the size-budget failure names the ask-approval recovery and carries the refusals
test("the pre-merge gate size-budget failure names MERGE-ASK-APPROVAL and carries the refusal on a keyed machine", () => {
  const f = fixture();
  ask(f.env);
  const evidence = (comments) => ({
    repo: REPO, pr: 7, currentHeadSha: HEAD,
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: HEAD, sizeOutcome: "escalate", sizeTouchesT1: false },
    comments,
  });
  const typed = buildPreMergeGateCheck(evidence([{ login: "owner", body: `approve merge ${HEAD}`, type: "User", trusted: true }]), 0, null, null, { patchId: PATCH, env: f.env });
  const text = typed.failures.find((m) => m.includes("size-budget requires a human APPROVED review"));
  assert.ok(text?.includes("MERGE-ASK-APPROVAL"), JSON.stringify(typed.failures));
  assert.ok(text.includes("has no hook marker"), "the refusal is appended");
  const none = buildPreMergeGateCheck(evidence([]), 0, null, null, { patchId: PATCH, env: f.env });
  assert.ok(none.failures.some((m) => m.includes("answers the approval question (MERGE-ASK-APPROVAL)")));
});

// Cluster 4: the ready-gate refusal text names the approval question
test("the standing-authorization refusal names the approval question next to the APPROVED review", () => {
  const text = policyChangeApprovalRefusal({ pr: 7, headSha: HEAD, approval: { reason: "no fresh approval", approvedBy: "owner" } });
  assert.ok(text.includes("MERGE-ASK-APPROVAL"));
  assert.ok(text.includes(ASK_APPROVAL_RECOVERY));
  assert.match(text, /APPROVED review/);
});

test("the historical Codex policy draft and post-ready size gate diagnose missing signed approval before another prompt", async () => {
  const f = fixture();
  const env = { ...f.env, CLAUDECODE: undefined, GITHUB_ACTIONS: undefined, CODEX_THREAD_ID: "fixture-codex-session" };
  const typed = `approve merge ${HEAD} patch-id ${PATCH}`;
  const ready = (body, readerEnv = env) => verifyPolicyChangeApproval({
    repo: REPO, pr: 7, headSha: HEAD, adrTripwire: { triggers: [{ type: "standing-authorizations-change" }] },
  }, {
    env: readerEnv,
    runChild: async (_cmd, args) => ({
      code: 0, stderr: "", stdout: JSON.stringify(
        args.includes(`repos/${REPO}`) ? { owner: { login: "owner" } }
          : [args.some((arg) => arg.includes("/comments")) && body ? [{ user: { login: "owner", type: "User" }, body }] : []],
      ),
    }),
  });
  const postReady = (body, readerEnv = env, head = HEAD, reviews = []) => buildPreMergeGateCheck({
    repo: REPO, pr: 7, currentHeadSha: head,
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: head, sizeOutcome: "escalate", sizeTouchesT1: false },
    comments: [{ login: "owner", body, type: "User", trusted: true }],
    reviews,
  }, 0, null, null, { patchId: PATCH, env: readerEnv });
  const assertRecovery = (message) => {
    assert.match(message, /protected approval interaction: unverified/);
    assert.match(message, /independent owner authentication: unverified/);
    assert.match(message, /trusted approval recording: unverified/);
    assert.match(message, /actual gate reader verifies a signed record in an isolated test/);
    assert.doesNotMatch(message, /APPROVED review|leave an|ask the operator the approval question again|removes|run the merge under Claude Code/i);
  };
  try {
    const { id } = ask(f.env);
    const draft = await ready(null);
    assert.equal(draft.satisfied, false);
    const draftReason = policyChangeApprovalRefusal({ pr: 7, headSha: HEAD, approval: draft });
    assertRecovery(draftReason);
    assert.match(draftReason, /reader can load its signing trust/);
    assert.match(draftReason, /consuming reader verification: unverified/);
    assert.match(draftReason, /No alternate session has been verified here/);
    const afterReady = postReady(typed);
    assert.equal(afterReady.ok, false);
    assertRecovery(afterReady.failures.join(" "));
    assert.match(afterReady.failures.join(" "), /has no hook marker/);
    const unsigned = filter(env, [{ login: "owner", body: typed }]);
    const project = (askApproval, sizeOutcome, gateEvidence, standingAuthorized = false) => {
      const evidence = { sizeOutcome, touchesT1: false };
      const verdict = evaluateMergePreconditions({
        humanApprovedBy: "owner", mergeable: "MERGEABLE", ciGreen: { green: true }, title: "fixture",
        currentHeadSha: HEAD, currentPatchId: PATCH, comments: askApproval.comments, reviews: [],
        gateEvidence, ...evidence, standingAuthorized, unresolvedChangesRequestedCount: 0,
      });
      return projectMergeApproval({
        verdict, askApproval, currentHeadSha: HEAD, currentPatchId: PATCH, evidence, unresolvedChangesRequestedCount: 0,
      });
    };
    const escalated = project(unsigned, "escalate", afterReady);
    assert.equal(escalated.approval.codexRecovery, [unsigned.codexRecovery, ...unsigned.refusals].join(" "));
    assert.equal(escalated.approval.approvalPath, null);
    assert.equal(escalated.approval.approveMergeLine, null);
    assert.equal(escalated.failures.find(f => f.precondition === "gate_evidence").reason, "The size-budget merge gate requires fresh human approval.");
    assert.doesNotMatch(JSON.stringify(escalated), /approve merge |--standing-authorization/);
    const drain = project(unsigned, "pass", { ok: true });
    const missing = drain.failures.find(f => f.precondition === "merge_approval");
    assert.match(missing.reason, /standing authorization or fresh approval/);
    assert.match(missing.recovery, /--standing-authorization/);
    assert.match(drain.approval.codexRecovery, /^If no recorded standing authorization applies/);
    const standing = project(unsigned, "pass", { ok: true }, true);
    assert.equal(standing.approval.approvalPath, "standing_authorization");
    assert.equal(standing.approval.codexRecovery, undefined);

    const marked = buildApprovalComment({ id, headSha: HEAD, patchId: PATCH });
    assert.equal((await ready(marked)).satisfied, true);
    assert.equal(postReady(marked, env, OTHER_HEAD).ok, true, "existing signed same-patch approval still counts");
    const signed = filter(env, [{ login: "owner", body: marked, type: "User" }]);
    assert.match(signed.codexRecovery, /verified a matching signed record/);
    assert.match(signed.codexRecovery, /trusted approval recording: unverified/);
    const accepted = project(signed, "escalate", { ok: true });
    assert.equal(accepted.approval.approvalPath, "comment_marker");
    assert.equal(accepted.approval.approveMergeLine, null);
    assert.equal(accepted.approval.codexRecovery, undefined);
    const reviews = [{ login: "reviewer", state: "CHANGES_REQUESTED", type: "User", trusted: true }];
    const blockedCheckpoint = postReady(marked, env, HEAD, reviews);
    assert.equal(blockedCheckpoint.ok, false);
    assert.deepEqual(blockedCheckpoint.failures, ["The size-budget merge gate requires resolution of the outstanding human change requests."]);
    const unresolvedChangesRequestedCount = countUnresolvedHumanChangesRequested(reviews);
    const digest = filter(env, [{ login: "owner", body: marked, type: "User" }]);
    const finalVerdict = evaluateMergePreconditions({
      humanApprovedBy: "owner", mergeable: "MERGEABLE", ciGreen: { green: true }, title: "fixture",
      gateEvidence: { ok: true }, sizeOutcome: "escalate", touchesT1: false, unresolvedChangesRequestedCount,
      currentHeadSha: HEAD, currentPatchId: PATCH, comments: digest.comments, reviews,
    });
    assert.equal(finalVerdict.approvalVia, "comment_marker");
    assert.ok(finalVerdict.failures.some(({ precondition }) => precondition === "size_budget_human_approval"));
    assert.ok(!finalVerdict.failures.some(({ precondition }) => precondition === "merge_approval"));
    assert.deepEqual(blockedCheckpoint.failures, [signedSizeApprovalBlocker(unresolvedChangesRequestedCount)]);
    const blockedReport = projectMergeApproval({
      verdict: finalVerdict, askApproval: digest, currentHeadSha: HEAD, currentPatchId: PATCH,
      evidence: { sizeOutcome: "escalate", touchesT1: false }, unresolvedChangesRequestedCount,
    });
    assert.equal(blockedReport.approval.codexRecovery, undefined, "outstanding change requests get no approval recovery");
    assert.equal(blockedReport.failures.find(({ precondition }) => precondition === "size_budget_human_approval").reason, signedSizeApprovalBlocker(unresolvedChangesRequestedCount));
    for (const otherEnv of [{ ...env, CLAUDECODE: "1" }, { ...env, GITHUB_ACTIONS: "true" }, { ...env, CODEX_THREAD_ID: undefined }]) {
      const approval = await ready(typed, otherEnv);
      assert.equal(approval.satisfied, false);
      assert.equal(approval.codexRecovery, undefined);
      assert.match(policyChangeApprovalRefusal({ pr: 7, headSha: HEAD, approval }), /answer the approval question under Claude Code/);
    }
    fs.chmodSync(f.dir, 0o750);
    for (const failure of [
      policyChangeApprovalRefusal({ pr: 7, headSha: HEAD, approval: await ready(marked) }),
      postReady(marked).failures.join(" "),
    ]) {
      assertRecovery(failure);
      assert.match(failure, /reader cannot load its configured signing trust/);
      assert.match(failure, /consuming reader verification: unavailable/);
      assert.match(failure, /restore that reader's access to the existing signed trust configuration/);
    }

    const keyless = { ...NO_APPROVAL_KEY_ENV, CODEX_THREAD_ID: env.CODEX_THREAD_ID };
    assert.equal((await ready(typed, keyless)).satisfied, true);
    assert.equal(postReady(typed, keyless, OTHER_HEAD).ok, true, "keyless same-patch approval still counts");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

// Cluster 7: the docs state the exact question template the parser accepts
test("the contracts cite MERGE-ASK-APPROVAL and the question template buildApprovalQuestion produces", () => {
  const template = buildApprovalQuestion({ repo: "<owner/name>", pr: "<n>", headSha: "<40-hex>", patchId: "<40-hex>" });
  for (const doc of ["skills/docs/main-agent-contract.md", "skills/docs/merge-preconditions.md"]) {
    const text = fs.readFileSync(path.join(repoRoot, doc), "utf8");
    assert.ok(text.includes("MERGE-ASK-APPROVAL"), doc);
    assert.ok(text.includes(template), `${doc} states the question template`);
  }
});

// The guard scans the whole argument tree at any depth and fails closed only past its node bound
test("the guard scans a deep argument tree, allows realistic nested MCP payloads and denies one over the node limit", () => {
  const f = fixture();
  const nest = (leaf, levels) => { let v = leaf; for (let i = 0; i < levels; i += 1) v = { a: v }; return v; };
  const key = { path: "~/.config/dev-loops/merge-approvals/.key" };
  const call = (tool_input) => runHook(GUARD_HOOK, { tool_name: "mcp__files__read", tool_input, cwd: f.root }, f.env);
  // The record directory is denied at any depth.
  assert.equal(decision(call(nest(key, 3))), "deny");
  assert.equal(decision(call(nest(key, 7))), "deny", "named below depth six");
  // Realistic payloads that nest past six levels and name no approval path pass.
  for (const payload of [
    { definition: { params: { segments: [{ conditions: [{ op: "is" }] }] } } },
    { blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "hi" }] }] }] },
    nest({ path: "x" }, 20),
    {},
  ]) {
    const r = call(payload);
    assert.equal(r.status, 0, JSON.stringify(payload));
    assert.equal(decision(r), "allow", JSON.stringify(payload));
  }
  // More nodes than the limit: denied with a message that states the limit and a recovery.
  const over = call({ items: Array.from({ length: 10001 }, () => "x") });
  assert.equal(over.status, 2);
  assert.match(over.stderr, /more than 10000 nodes/);
  assert.match(over.stderr, /split or shrink the arguments/);
});

// Cluster 16: the gh stub applies only under the test flag
test("the post hook ignores DEVLOOPS_GH_COMMAND without the test flag", () => {
  const f = fixture();
  const { DEVLOOPS_APPROVAL_TEST_MODE: _flag, ...noFlag } = f.env;
  // A `gh` earlier on PATH is the one the hook runs; the DEVLOOPS_GH_COMMAND stub is not.
  const bin = path.join(f.root, "bin");
  const viaPath = path.join(f.root, "gh-path-args.txt");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${viaPath}"\n`, { mode: 0o755 });
  runHook(POST_HOOK, askPayload(question()), { ...noFlag, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(fs.existsSync(f.out), false, "the stub did not run");
  assert.equal(fs.existsSync(viaPath), true, "gh from PATH ran");
});

// verifyRecord fail-closed branches: a symlinked record, an unparseable record and a record without a mac
test("a symlinked, unparseable or mac-less record file is refused with the ask-again recovery", () => {
  const f = fixture();
  const { id, record } = ask(f.env);
  const file = path.join(f.dir, `${id}.json`);
  const valid = fs.readFileSync(file, "utf8");
  const { mac: _mac, ...noMac } = record;
  const copy = path.join(f.root, "record-copy.json");
  const cases = {
    symlink: () => { fs.writeFileSync(copy, valid); fs.symlinkSync(copy, file); },
    "non-JSON": () => fs.writeFileSync(file, "not json"),
    "no mac": () => fs.writeFileSync(file, JSON.stringify(noMac)),
  };
  for (const [name, plant] of Object.entries(cases)) {
    fs.rmSync(file, { force: true });
    plant();
    const { comments, refusals } = filter(f.env, [comment(id)]);
    assert.equal(comments.length, 0, name);
    assert.equal(refusals.length, 1, name);
    assert.ok(refusals[0].includes(ASK_APPROVAL_RECOVERY), name);
  }
});

// Current facts compare trimmed and case-folded, like verifyFreshHumanApproval
test("filterAskApprovalComments matches the current patch-id and head case-insensitively after a head change", () => {
  const f = fixture();
  const { id } = ask(f.env);
  const base = { currentHeadSha: OTHER_HEAD };
  for (const patch of [PATCH, PATCH.toUpperCase(), ` ${PATCH} `]) {
    assert.equal(filter(f.env, [comment(id)], { ...base, currentPatchId: patch }).comments.length, 1, JSON.stringify(patch));
  }
  for (const patch of [OTHER_PATCH, "", null]) {
    assert.equal(filter(f.env, [comment(id)], { ...base, currentPatchId: patch }).comments.length, 0, JSON.stringify(patch));
  }
  assert.equal(filter(f.env, [comment(id)], { currentHeadSha: ` ${HEAD.toUpperCase()} ` }).comments.length, 1, "uppercase current head");
});

// Key creation: only the link may meet an existing key
test("a stale temp key file does not block key creation", () => {
  const f = fixture();
  fs.mkdirSync(f.dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.dir, `.key.${process.pid}.tmp`), "stale", { mode: 0o600 });
  const { id } = ask(f.env);
  assert.equal(filter(f.env, [comment(id)]).comments.length, 1, "the key and record were created");
  assert.equal(fs.readFileSync(path.join(f.dir, ".key")).length, 32);
});

// A model-supplied answers map on an approval question is denied before the dialog
test("the AskUserQuestion guard denies a pre-filled answers map on an approval question only", () => {
  const f = fixture();
  const text = question();
  const q = { question: text, options: YES_NO, multiSelect: false };
  const call = (tool_input) => runHook(ANSWERS_GUARD, { tool_name: "AskUserQuestion", tool_input, cwd: f.root }, f.env);
  const denied = call({ questions: [q], answers: { [text]: "Yes" } });
  assert.equal(decision(denied), "deny");
  assert.match(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, /answered in the dialog/);
  assert.equal(decision(call({ questions: [q], answers: { other: "No" } })), "deny", "any non-empty answers map");
  assert.equal(decision(call({ questions: [q] })), "allow", "no answers");
  assert.equal(decision(call({ questions: [q], answers: {} })), "allow", "empty answers");
  const color = { question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] };
  assert.equal(decision(call({ questions: [color], answers: { "Which color?": "Red" } })), "allow", "non-approval question");
  assert.equal(decision(call({})), "allow", "unknown shape");
});

// GATE-EXEC-CAP-BRAKES: the round grant is a second signed record kind in the same directory.
const GRANT = { gate: "draft_gate", round: 5, repo: REPO, pr: 7, headSha: HEAD };
const GRANT_OPTIONS = [{ label: "Yes", description: "Grant this round" }, { label: "No", description: "Do not grant" }];
const grantQuestion = (over = {}) => buildGrantQuestion({ ...GRANT, ...over });
const grantPayload = (text = grantQuestion(), answer = "Yes", over = {}) => askPayload(text, answer, { options: GRANT_OPTIONS, header: "Grant", ...over });
const grantRecord = (env, over = {}) => writeApprovalRecord({ approval: extractYesGrant(grantPayload(grantQuestion(over))), session: "s1" }, env);
const granted = (env, over = {}) => readRoundGrant({ ...GRANT, ...over }, env);
const hookText = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

test("the grant question parses only in its exact form, and extraction records only an exact Yes to the fixed options", () => {
  assert.deepEqual(parseGrantQuestion(grantQuestion()), { ...GRANT, patchId: null });
  assert.equal(grantQuestion({ gate: "pre_approval_gate" }), `Grant pre_approval_gate round 5 for ${REPO} PR #7 at head ${HEAD}?`);
  assert.ok(GRANT_QUESTION_TEMPLATE.startsWith("Grant <draft_gate|pre_approval_gate> round <r> for <owner/name> PR #<n> at head <40-hex>?"));
  const refusedQuestions = [
    grantQuestion({ gate: "review" }), grantQuestion({ gate: "draft" }), grantQuestion({ round: 0 }), grantQuestion({ round: -1 }), grantQuestion({ round: 1.5 }),
    grantQuestion({ round: "05" }), grantQuestion({ round: 2 ** 60 }), grantQuestion({ pr: 0 }), grantQuestion({ pr: "07" }), grantQuestion({ repo: "./fixture" }),
    grantQuestion({ repo: "example/.." }), grantQuestion({ repo: "example" }), grantQuestion({ headSha: HEAD.toUpperCase() }), grantQuestion({ headSha: "a".repeat(39) }),
    `${grantQuestion()} Also approve the merge.`, ` ${grantQuestion()}`, grantQuestion().slice(0, -1), grantQuestion().replace("Grant", "Approve"), question(), 7, null,
  ];
  for (const text of refusedQuestions) {
    assert.equal(parseGrantQuestion(text), null, String(text));
    assert.equal(extractYesGrant(grantPayload(text)), null, String(text));
  }
  const [yes, no] = GRANT_OPTIONS;
  const refusedPayloads = [
    grantPayload(grantQuestion(), "yes"), grantPayload(grantQuestion(), "No"), grantPayload(grantQuestion(), "Yes, but wait"), grantPayload(grantQuestion(), "Yes", { multiSelect: true }),
    grantPayload(grantQuestion(), "Yes", { options: YES_NO }), grantPayload(grantQuestion(), "Yes", { options: [yes, no, { label: "Later", description: "Later" }] }),
    grantPayload(grantQuestion(), "Yes", { options: [yes] }), grantPayload(grantQuestion(), "Yes", { options: [{ ...yes, description: "Grant more" }, no] }),
    grantPayload(grantQuestion(), "Yes", { options: [{ ...yes, preview: "x" }, no] }),
  ];
  for (const payload of refusedPayloads) assert.equal(extractYesGrant(payload), null, JSON.stringify(payload.tool_input.questions[0].options));
  assert.equal(extractYesGrant(askPayload(question())), null, "a merge approval is no grant");
  assert.equal(extractYesApproval(grantPayload()), null, "a grant is no merge approval");
  assert.equal(extractYesGrant(grantPayload(grantQuestion(), "Yes", { options: [no, yes] }))?.question, grantQuestion());
  assert.equal(hasGrantQuestion(grantPayload()), true);
  assert.equal(hasGrantQuestion(askPayload(question())), false);
  assert.deepEqual(["declined", "other", "unknown_shape", "near_miss", null], [
    classifyGrantOutcome(grantPayload(grantQuestion(), "No")),
    classifyGrantOutcome(grantPayload(grantQuestion(), "Maybe")),
    classifyGrantOutcome({ ...grantPayload(), tool_response: { answers: null } }),
    classifyGrantOutcome(grantPayload(grantQuestion({ round: "05" }))),
    classifyGrantOutcome(askPayload(question())),
  ]);
});

test("the hook records one signed grant for an exact Yes, reports both outcomes without a record id and posts no comment", () => {
  const f = fixture();
  const r = runHook(POST_HOOK, grantPayload(), f.env);
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(f.dir).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(f.dir, files[0]), "utf8"));
  assert.deepEqual([record.repo, record.pr, record.headSha, record.patchId, record.answer, record.question], [REPO, 7, HEAD, null, "Yes", grantQuestion()]);
  assert.deepEqual(granted(f.env), { granted: true, keyProblem: null });
  assert.match(hookText(r), /round grant recorded for draft_gate round 5 of example\/fixture#7 at head a{40}/);
  assert.doesNotMatch(hookText(r), /[0-9a-f]{64}/u, "no record id");
  assert.equal(fs.existsSync(f.out), false, "no gh call, no comment");
  for (const [payload, reason] of [
    [grantPayload(grantQuestion(), "No"), /operator declined the grant.*Do not ask again/],
    [grantPayload(grantQuestion(), "Yes", { options: YES_NO }), /not exactly "Yes".*`Grant <draft_gate\|pre_approval_gate> round <r>/],
    [grantPayload(grantQuestion({ round: "05" })), /does not equal the grant template.*`Grant <draft_gate/],
  ]) {
    const g = fixture();
    const out = runHook(POST_HOOK, payload, g.env);
    assert.match(hookText(out), /round grant not recorded/);
    assert.match(hookText(out), reason);
    assert.deepEqual(fs.existsSync(g.dir) ? fs.readdirSync(g.dir) : [], [], "nothing recorded");
    assert.equal(fs.existsSync(g.out), false);
  }
});

test("the grant hook names the key recovery and records nothing when the record write fails on a key problem", () => {
  const f = fixture();
  const real = path.join(f.root, "real");
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, f.dir);
  const text = hookText(runHook(POST_HOOK, grantPayload(), f.env));
  assert.match(text, /round grant not recorded/);
  assert.ok(text.includes(`${ASK_APPROVAL_KEY_RECOVERY} ${GRANT_KEY_RECOVERY_TEXT}`), "the grant recovery sentence follows the key recovery");
  assert.equal(text.includes(GRANT_OPTIONS_TEXT), false, "a key problem names the key recovery, not the ask-again text");
  assert.deepEqual(fs.readdirSync(real), [], "no record is written");
});

test("the reader grants only the one round of the one gate, PR, repo and head that the signed question names", () => {
  const f = fixture();
  grantRecord(f.env);
  assert.deepEqual(granted(f.env), { granted: true, keyProblem: null });
  assert.equal(granted(f.env, { repo: REPO.toUpperCase() }).granted, true, "the repo compares case-insensitively");
  assert.equal(granted(f.env, { headSha: ` ${HEAD.toUpperCase()} ` }).granted, true, "a rebuild at the same head reads the same grant");
  for (const [name, over] of [["head", { headSha: OTHER_HEAD }], ["gate", { gate: "pre_approval_gate" }], ["PR", { pr: 8 }], ["round", { round: 6 }], ["earlier round", { round: 4 }], ["repo", { repo: "example/other" }]]) {
    assert.equal(granted(f.env, over).granted, false, `another ${name} grants nothing`);
  }
  const g = fixture();
  ask(g.env);
  assert.equal(granted(g.env).granted, false, "a merge approval record grants no round");
});

test("the reader grants nothing for a record that fails verification, a temp file, no key or an unusable key", () => {
  const f = fixture();
  const { id, record } = grantRecord(f.env);
  const file = path.join(f.dir, `${id}.json`);
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, JSON.stringify({ ...record, mac: "0".repeat(64) }));
  assert.equal(granted(f.env).granted, false, "a bad MAC");
  fs.writeFileSync(file, original);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), headSha: OTHER_HEAD }));
  assert.equal(granted(f.env, { headSha: OTHER_HEAD }).granted, false, "an edited record");
  fs.rmSync(file);
  fs.writeFileSync(path.join(f.dir, `${"e".repeat(64)}.json`), original);
  assert.equal(granted(f.env).granted, false, "a file name that is not the id derived from the MAC");
  fs.rmSync(path.join(f.dir, `${"e".repeat(64)}.json`));
  const elsewhere = path.join(f.root, "elsewhere.json");
  fs.writeFileSync(elsewhere, original);
  fs.symlinkSync(elsewhere, file);
  assert.equal(granted(f.env).granted, false, "a symlink");
  fs.rmSync(file);
  fs.writeFileSync(`${file}.${process.pid}.tmp`, original);
  assert.equal(granted(f.env).granted, false, "a temp file left by a hook crash");
  assert.deepEqual(granted({ ...f.env, DEVLOOPS_APPROVAL_DIR: path.join(f.root, "no-such-dir") }), { granted: false, keyProblem: null }, "no key on this machine");
  fs.writeFileSync(file, original);
  assert.equal(granted(f.env).granted, true, "the same record verifies once it is a regular file");
  fs.chmodSync(path.join(f.dir, ".key"), 0o644);
  const unusable = granted(f.env);
  assert.equal(unusable.granted, false, "an unusable key fails closed");
  assert.match(unusable.keyProblem, /not a private regular file/);
});

test("the merge reader refuses a comment that cites a grant record, whatever head the comment line names", () => {
  const f = fixture();
  const { id } = grantRecord(f.env);
  const { comments, refusals } = filter(f.env, [comment(id, HEAD, null)], { currentPatchId: null });
  assert.equal(comments.length, 0);
  assert.match(refusals[0], /not the merge approval question/);
  const merge = ask(f.env);
  assert.equal(filter(f.env, [comment(merge.id)]).comments.length, 1, "a merge approval record still passes");
});

// GATE-EXEC-PROPORTIONALITY: the light-track grant is a third signed record kind in the same directory.
const LT = { repo: REPO, targetType: "issue", pr: 9 };
const LT_OPTIONS = [{ label: "Yes", description: "Approve the light track" }, { label: "No", description: "Do not approve" }];
const ltQuestion = (over = {}) => buildLightTrackQuestion({ ...LT, ...over });
const ltPayload = (text = ltQuestion(), answer = "Yes", over = {}) => askPayload(text, answer, { options: LT_OPTIONS, header: "Light track", ...over });
const ltRecord = (env, over = {}) => writeApprovalRecord({ approval: extractYesLightTrack(ltPayload(ltQuestion(over))), session: "s1" }, env);
const lightGranted = (env, over = {}) => readLightTrackGrant({ repo: REPO, targetType: "issue", number: 9, ...over }, env);
// A gh stub that logs every call and answers the target read with `state` ("<open|closed> <is a PR>").
function ltFixture(state = "open false") {
  const f = fixture();
  fs.writeFileSync(f.stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${f.out}"\nif [ "$1" = api ]; then printf '%s\\n' "${state}"; fi\n`, { mode: 0o755 });
  return f;
}
const ghLog = (f) => (fs.existsSync(f.out) ? fs.readFileSync(f.out, "utf8") : "");
const recordFiles = (f) => (fs.existsSync(f.dir) ? fs.readdirSync(f.dir).filter((n) => n.endsWith(".json")) : []);

test("the light-track question parses only in its exact form, and extraction records only an exact Yes to the fixed options", () => {
  assert.deepEqual(parseLightTrackQuestion(ltQuestion()), { ...LT, headSha: null, patchId: null });
  assert.equal(ltQuestion({ targetType: "PR" }), `Approve light track for ${REPO} PR #9?`);
  assert.equal(parseLightTrackQuestion(ltQuestion({ targetType: "PR" })).targetType, "PR");
  assert.equal(LIGHT_TRACK_QUESTION_TEMPLATE, "Approve light track for <owner/name> <issue|PR> #<n>?");
  const refusedQuestions = [
    ltQuestion({ targetType: "pr" }), ltQuestion({ targetType: "pull" }), ltQuestion({ pr: 0 }), ltQuestion({ pr: "09" }), ltQuestion({ pr: -1 }), ltQuestion({ pr: 2 ** 60 }),
    ltQuestion({ repo: "./fixture" }), ltQuestion({ repo: "example/.." }), ltQuestion({ repo: "example" }), `${ltQuestion()} Also approve the merge.`, ` ${ltQuestion()}`,
    ltQuestion().slice(0, -1), ltQuestion().replace("light track", "light-track"), question(), grantQuestion(), 9, null,
  ];
  for (const text of refusedQuestions) {
    assert.equal(parseLightTrackQuestion(text), null, String(text));
    assert.equal(extractYesLightTrack(ltPayload(text)), null, String(text));
  }
  const [yes, no] = LT_OPTIONS;
  const refusedPayloads = [
    ltPayload(ltQuestion(), "yes"), ltPayload(ltQuestion(), "No"), ltPayload(ltQuestion(), "Yes, but wait"), ltPayload(ltQuestion(), "Yes", { multiSelect: true }),
    ltPayload(ltQuestion(), "Yes", { options: YES_NO }), ltPayload(ltQuestion(), "Yes", { options: [yes, no, { label: "Later", description: "Later" }] }),
    ltPayload(ltQuestion(), "Yes", { options: [yes] }), ltPayload(ltQuestion(), "Yes", { options: [{ ...yes, description: "Approve more" }, no] }),
    ltPayload(ltQuestion(), "Yes", { options: [{ ...yes, preview: "x" }, no] }),
  ];
  for (const payload of refusedPayloads) assert.equal(extractYesLightTrack(payload), null, JSON.stringify(payload.tool_input.questions[0].options));
  assert.equal(extractYesLightTrack(askPayload(question())), null, "a merge approval is no light-track grant");
  assert.equal(extractYesLightTrack(grantPayload()), null, "a round grant is no light-track grant");
  assert.equal(extractYesApproval(ltPayload()), null, "a light-track grant is no merge approval");
  assert.equal(extractYesGrant(ltPayload()), null, "a light-track grant is no round grant");
  assert.equal(extractYesLightTrack(ltPayload(ltQuestion(), "Yes", { options: [no, yes] }))?.question, ltQuestion());
  assert.equal(hasLightTrackQuestion(ltPayload()), true);
  assert.equal(hasLightTrackQuestion(askPayload(question())), false);
  assert.deepEqual(["declined", "other", "unknown_shape", "near_miss", null], [
    classifyLightTrackOutcome(ltPayload(ltQuestion(), "No")),
    classifyLightTrackOutcome(ltPayload(ltQuestion(), "Maybe")),
    classifyLightTrackOutcome({ ...ltPayload(), tool_response: { answers: null } }),
    classifyLightTrackOutcome(ltPayload(ltQuestion({ pr: "09" }))),
    classifyLightTrackOutcome(askPayload(question())),
  ]);
  assert.equal(buildLightTrackComment(LT), `approve light-track ${REPO} issue #9\n<!-- dev-loops:ask-approval kind=light-track -->`);
});

test("the hook records one signed light-track grant and posts the two-line audit comment on an open issue or PR, without a record id", () => {
  for (const [targetType, state, noun] of [["issue", "open false", "issue"], ["PR", "open true", "pr"]]) {
    const f = ltFixture(state);
    const r = runHook(POST_HOOK, ltPayload(ltQuestion({ targetType })), f.env);
    assert.equal(r.status, 0, r.stderr);
    const files = recordFiles(f);
    assert.equal(files.length, 1, targetType);
    const record = JSON.parse(fs.readFileSync(path.join(f.dir, files[0]), "utf8"));
    assert.deepEqual([record.repo, record.pr, record.headSha, record.patchId, record.answer, record.question], [REPO, 9, null, null, "Yes", ltQuestion({ targetType })]);
    assert.deepEqual(ghLog(f).split("\n").slice(0, 2), [`api repos/${REPO}/issues/9 --jq "\\(.state) \\(.pull_request != null)"`, `${noun} comment 9 --repo ${REPO} --body approve light-track ${REPO} ${targetType} #9`]);
    assert.ok(ghLog(f).endsWith("<!-- dev-loops:ask-approval kind=light-track -->\n"), "the marker is line 2 of the body");
    assert.equal(ghLog(f).trim().split("\n").length, 3, "one read and one comment");
    assert.deepEqual(lightGranted(f.env, { targetType }), { granted: true, keyProblem: null });
    assert.match(hookText(r), /light track recorded for example\/fixture \w+ #9 and the audit comment posted/);
    assert.doesNotMatch(hookText(r), /[0-9a-f]{64}/u, "no record id");
    assert.doesNotMatch(ghLog(f), /[0-9a-f]{64}/u, "the comment names no record id");
  }
});

test("a no answer, a changed question, a closed target and a number of the other kind record and post nothing", () => {
  const cases = [
    [ltPayload(ltQuestion(), "No"), "open false", /operator declined the light track.*Do not ask again/],
    [ltPayload(ltQuestion(), "Yes", { options: YES_NO }), "open false", /not exactly "Yes".*`Approve light track for <owner\/name>/],
    [ltPayload(ltQuestion({ pr: "09" })), "open false", /does not equal the light-track template/],
    [ltPayload(ltQuestion()), "closed false", /light track not recorded: the write step failed \(example\/fixture issue #9 is not open\)/],
    [ltPayload(ltQuestion({ targetType: "PR" })), "closed true", /is not open/],
    [ltPayload(ltQuestion()), "open true", /#9 in example\/fixture is a PR, not an issue/],
    [ltPayload(ltQuestion({ targetType: "PR" })), "open false", /#9 in example\/fixture is an issue, not a PR/],
    [ltPayload(ltQuestion()), "", /is not open/],
  ];
  for (const [payload, state, reason] of cases) {
    const f = ltFixture(state);
    const text = hookText(runHook(POST_HOOK, payload, f.env));
    assert.match(text, /GATE-EXEC-PROPORTIONALITY: light track not recorded/);
    assert.match(text, reason);
    assert.deepEqual(recordFiles(f), [], "nothing recorded");
    assert.doesNotMatch(ghLog(f), /comment/, "nothing posted");
  }
});

test("the light-track hook names the key recovery and records nothing when the record write fails on a key problem", () => {
  const f = ltFixture();
  const real = path.join(f.root, "real");
  fs.mkdirSync(real, { mode: 0o700 });
  fs.symlinkSync(real, f.dir);
  const text = hookText(runHook(POST_HOOK, ltPayload(), f.env));
  assert.match(text, /light track not recorded: the write step failed/);
  assert.ok(text.includes(ASK_APPROVAL_KEY_RECOVERY));
  assert.equal(text.includes(LIGHT_TRACK_OPTIONS_TEXT), false, "a key problem names the key recovery, not the ask-again text");
  assert.deepEqual(fs.readdirSync(real), [], "no record is written");
  assert.doesNotMatch(ghLog(f), /comment/, "nothing posted");
});

test("a failed audit comment post removes the just-written record, names the post step and leaves no light-track grant", () => {
  const f = ltFixture();
  fs.writeFileSync(f.stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${f.out}"\nif [ "$1" = api ]; then printf 'open false\\n'; else exit 1; fi\n`, { mode: 0o755 });
  const text = hookText(runHook(POST_HOOK, ltPayload(), f.env));
  assert.match(text, /light track not recorded: the post step failed/);
  assert.match(text, /The record was removed, but the audit comment may still exist on the target\. Check the target before asking again\./);
  assert.deepEqual(recordFiles(f), [], "the record is removed");
  assert.equal(lightGranted(f.env).granted, false);
});

test("a failed record removal after a failed post reports only the error code, never the record path or id", { skip: process.getuid?.() === 0 }, () => {
  const f = ltFixture();
  // The stub makes the approval directory read-only during the post, so the removal that follows fails with EACCES.
  fs.writeFileSync(f.stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${f.out}"\nif [ "$1" = api ]; then printf 'open false\\n'; else chmod 500 "${f.dir}"; exit 1; fi\n`, { mode: 0o755 });
  try {
    const text = hookText(runHook(POST_HOOK, ltPayload(), f.env));
    const [id] = recordFiles(f).map((name) => name.replace(/\.json$/, ""));
    assert.ok(id, "the record remains");
    assert.match(text, /A record remains on this machine \(EACCES\)/);
    assert.equal(text.includes(id), false, "the output holds no record id");
    assert.equal(text.includes(f.dir), false, "the output holds no approval directory path");
  } finally {
    fs.chmodSync(f.dir, 0o700);
  }
});

test("the keyed reader grants only the one repo, target type and number that the signed question names", () => {
  const f = fixture();
  ltRecord(f.env);
  assert.deepEqual(lightGranted(f.env), { granted: true, keyProblem: null });
  assert.equal(lightGranted(f.env, { repo: REPO.toUpperCase() }).granted, true, "the repo compares case-insensitively");
  assert.equal(lightGranted(f.env, { number: "9" }).granted, true, "a string number reads the same grant");
  for (const [name, over] of [["PR kind", { targetType: "PR" }], ["number", { number: 10 }], ["repo", { repo: "example/other" }]]) {
    assert.equal(lightGranted(f.env, over).granted, false, `another ${name} grants nothing`);
  }
  // No kind counts as another: a merge approval and a round grant on the same number grant no light track.
  const g = fixture();
  ask(g.env, { pr: 9 });
  grantRecord(g.env, { pr: 9 });
  assert.equal(lightGranted(g.env).granted, false, "a merge approval or round grant is no light-track grant");
  // A light-track record is no merge approval and no round grant.
  const merge = filter(f.env, [comment(ltRecord(f.env).id, HEAD, null)], { pr: 9, currentPatchId: null });
  assert.equal(merge.comments.length, 0);
  assert.match(merge.refusals[0], /not the merge approval question/);
  assert.equal(readRoundGrant({ ...GRANT, pr: 9 }, f.env).granted, false);
});

test("the keyed reader grants nothing for a record that fails verification, a temp file, no key or an unusable key", () => {
  const f = fixture();
  const { id, record } = ltRecord(f.env);
  const file = path.join(f.dir, `${id}.json`);
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, JSON.stringify({ ...record, mac: "0".repeat(64) }));
  assert.equal(lightGranted(f.env).granted, false, "a bad MAC");
  fs.rmSync(file);
  fs.writeFileSync(`${file}.${process.pid}.tmp`, original);
  assert.equal(lightGranted(f.env).granted, false, "a temp file left by a hook crash");
  assert.deepEqual(lightGranted({ ...f.env, DEVLOOPS_APPROVAL_DIR: path.join(f.root, "no-such-dir") }), { granted: false, keyProblem: null }, "no key on this machine");
  fs.writeFileSync(file, original);
  assert.equal(lightGranted(f.env).granted, true, "the same record verifies once it is a regular file");
  fs.chmodSync(path.join(f.dir, ".key"), 0o644);
  const unusable = lightGranted(f.env);
  assert.equal(unusable.granted, false, "an unusable key fails closed");
  assert.match(unusable.keyProblem, /not a private regular file/);
});

// Merge-owner grants. Every case writes and consumes under an injected env, never the real approval directory.
const grantDir = (f) => path.join(f.dir, "merge-owner");
const grantFiles = (f) => fs.readdirSync(grantDir(f));
const consume = (f, argv = ["--pr", "7"]) => consumeMergeOwnerGrant({ now: Date.now(), argv }, f.env);
const SCRIPT = "node scripts/github/merge-pr.mjs";
const CMD = `${SCRIPT} --pr 7`;
const plant = (f, name, ageMs = 0) => {
  fs.mkdirSync(grantDir(f), { recursive: true, mode: 0o700 });
  const file = path.join(grantDir(f), name);
  fs.writeFileSync(file, CMD, { mode: 0o600 });
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
  return file;
};

test("a grant write creates a 0700 directory and one 0600 file, and no approval key", () => {
  const f = fixture();
  writeMergeOwnerGrant(CMD, f.env);
  assert.equal(approvalKeyPresent(f.env), false);
  assert.equal(fs.statSync(grantDir(f)).mode & 0o777, 0o700);
  const [name] = grantFiles(f);
  assert.match(name, /^[0-9a-f]{32}$/);
  assert.equal(fs.statSync(path.join(grantDir(f), name)).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(grantDir(f), name), "utf8"), CMD);
});

test("one grant serves one run, two grants serve two, and no directory serves none", () => {
  const f = fixture();
  assert.equal(consume(f), false);
  writeMergeOwnerGrant(CMD, f.env);
  writeMergeOwnerGrant(CMD, f.env);
  assert.deepEqual([consume(f), consume(f), consume(f)], [true, true, false]);
});

test("a grant serves only the argv that equals the words after its script word", () => {
  const approver = ["--pr", "5", "--human-approved-by", "mfittko"];
  for (const [command, argv] of [
    [`${SCRIPT} --pr 52`, ["--pr", "5"]],
    [`${SCRIPT} --pr 5 --check`, ["--pr", "5"]],
    [`${SCRIPT} --pr 5`, ["--pr", "5", "--check"]],
    [`${SCRIPT} --pr 5 --human-approved-by mfittko-bot`, approver],
    [`${SCRIPT} --pr 5`, ["--method", "merge"]],
    [`${SCRIPT} --pr "$PR"`, ["--pr", "7"]],
    [`${SCRIPT} --pr 5 # --check`, ["--pr", "5", "--check"]],
    ["echo --pr 5", ["--pr", "5"]],
    [`${SCRIPT} --pr '5`, ["--pr", "5"]],
    // An expanding word after the script word: the run's argv is not the text the hook saw.
    [`${SCRIPT} --pr "$PR"`, ["--pr", "$PR"]],
    [`${SCRIPT} --pr $PR`, ["--pr", "$PR"]],
    [`${SCRIPT} --pr $(cat n)`, ["--pr", "$(cat n)"]],
    [`${SCRIPT} --pr "\`cat n\`"`, ["--pr", "`cat n`"]],
    [`${SCRIPT} --pr \`cat n\``, ["--pr", "`cat n`"]],
    [`${SCRIPT} --pr *`, ["--pr", "*"]],
    [`${SCRIPT} --pr 5?`, ["--pr", "5?"]],
    [`${SCRIPT} --pr [5]`, ["--pr", "[5]"]],
    [`${SCRIPT} --pr {5,6}`, ["--pr", "{5,6}"]],
    [`${SCRIPT} --pr ~/n`, ["--pr", "~/n"]],
    // The script word is neither the command word nor the first operand of node, bun or dev-loops-run.
    [`echo ${CMD}`, ["--pr", "7"]],
    ["printf '%s' scripts/github/merge-pr.mjs --pr 7", ["--pr", "7"]],
    ["rg scripts/github/merge-pr.mjs --pr 7", ["--pr", "7"]],
    ["node other.mjs scripts/github/merge-pr.mjs --pr 7", ["--pr", "7"]],
    ["node -e code scripts/github/merge-pr.mjs --pr 7", ["--pr", "7"]],
    // An interpreter flag that checks, tests or evaluates does not run the script.
    ...["-c", "--check", "--test", "-e", "-p", "--eval", "--print", "--check=x", "--test=x", "--eval=1", "--print=1", "-pe", "-v", "--version", "-h", "--help"]
      .map((flag) => [`node ${flag} scripts/github/merge-pr.mjs --pr 7`, ["--pr", "7"]]),
  ]) {
    const f = fixture();
    writeMergeOwnerGrant(command, f.env);
    assert.equal(consume(f, argv), false, command);
    assert.equal(grantFiles(f).length, 1, "an unmatched fresh grant stays");
  }
  for (const [command, argv] of [
    [`dev-loops-run --repo-root /x scripts/github/merge-pr.mjs --repo "o/r" --pr 5 2>&1 | jq .ok`, ["--repo", "o/r", "--pr", "5"]],
    [`${SCRIPT} --pr 5 --check && ${SCRIPT} --pr 5`, ["--pr", "5"]],
    [`${SCRIPT} \\\n  --repo o/r \\\n  --pr 5`, ["--repo", "o/r", "--pr", "5"]],
    [`${SCRIPT} --human-approved-by "" --pr 5`, ["--human-approved-by", "", "--pr", "5"]],
    // Literal single-quoted and escaped words stay matchable, and so does a quoted glob character.
    [`${SCRIPT} --pr '$PR' \\* "a*b" \\~x`, ["--pr", "$PR", "*", "a*b", "~x"]],
    ["./scripts/github/merge-pr.mjs --pr 5", ["--pr", "5"]],
    ["GH_TOKEN=x timeout 60 bun run scripts/github/merge-pr.mjs --pr 5", ["--pr", "5"]],
    ["node --import ./x.mjs scripts/github/merge-pr.mjs --pr 5", ["--pr", "5"]],
    // The script word under its .mts name serves too, and an argument keeps its own extension.
    ["dev-loops-run scripts/github/merge-pr.mts --body-file a.mts", ["--body-file", "a.mts"]],
  ]) {
    const f = fixture();
    writeMergeOwnerGrant(command, f.env);
    assert.equal(consume(f, argv), true, command);
  }
});

test("a stale or future grant is deleted and does not count, and a later write counts", () => {
  const f = fixture();
  plant(f, "a".repeat(32), 31_000);
  plant(f, "b".repeat(32), -60_000);
  assert.equal(consume(f), false);
  assert.deepEqual(grantFiles(f), []);
  writeMergeOwnerGrant(CMD, f.env);
  assert.equal(consume(f), true);
});

test("a symlink, a directory and a misnamed entry never count", () => {
  const f = fixture();
  const misnamed = plant(f, "not-a-grant");
  fs.symlinkSync(misnamed, path.join(grantDir(f), "c".repeat(32)));
  fs.mkdirSync(path.join(grantDir(f), "d".repeat(32)));
  assert.equal(consume(f), false);
  assert.equal(grantFiles(f).length, 3);
});

test("an unlink that loses the race moves on to the next matching grant", () => {
  const f = fixture();
  plant(f, "a".repeat(32));
  plant(f, "b".repeat(32));
  const real = fs.unlinkSync;
  let calls = 0;
  const spy = spyOn(fs, "unlinkSync").mockImplementation((file) => {
    if (calls++ === 0) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return real(file);
  });
  try { assert.equal(consume(f), true); } finally { spy.mockRestore(); }
  assert.deepEqual(grantFiles(f), ["a".repeat(32)]);
});

test("a grant directory that is loose or a symlink throws", () => {
  const loose = fixture();
  plant(loose, "a".repeat(32));
  fs.chmodSync(grantDir(loose), 0o755);
  assert.throws(() => consume(loose), /not a private directory/);
  const linked = fixture();
  plant(linked, "a".repeat(32));
  fs.renameSync(grantDir(linked), `${grantDir(linked)}-real`);
  fs.symlinkSync(`${grantDir(linked)}-real`, grantDir(linked));
  assert.throws(() => consume(linked), /not a private directory/);
});

test("the override variables on process.env do not move the directory", () => {
  const f = fixture();
  const keys = ["DEVLOOPS_APPROVAL_TEST_MODE", "DEVLOOPS_APPROVAL_DIR"];
  const saved = keys.map((k) => process.env[k]);
  Object.assign(process.env, { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: f.dir });
  try {
    assert.equal(approvalDir(), path.join(os.userInfo().homedir, ".config", "dev-loops", "merge-approvals"));
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test("the guard denies a Write, Edit, Bash and grant-function call on the merge-owner directory", () => {
  const f = fixture();
  const target = path.join(f.dir, "merge-owner", "a".repeat(32));
  for (const input of [
    { tool_name: "Write", tool_input: { file_path: target, content: "x" } },
    { tool_name: "Edit", tool_input: { file_path: target, old_string: "a", new_string: "b" } },
    { tool_name: "Bash", tool_input: { command: `echo x > ${target}` } },
    { tool_name: "Bash", tool_input: { command: "node -e 'writeMergeOwnerGrant(\"x\")'" } },
  ]) assert.equal(decision(runHook(GUARD_HOOK, { ...input, cwd: f.root }, f.env)), "deny", JSON.stringify(input));
});

// ADR 3300: the Copilot disposition question posts the operator marker and writes no record.
const REVIEW_ID = "PRR_kwDOAbc-1_x";
const dispositionQuestion = (over = {}) => buildCopilotDispositionQuestion({ repo: REPO, pr: 7, reviewId: REVIEW_ID, headSha: HEAD, ...over });
const DISPOSITION_OPTIONS = [{ label: "Yes", description: "Record the operator disposition" }, { label: "No", description: "Do not record" }];
const dispositionPayload = (answer = "Yes", text = dispositionQuestion()) => askPayload(text, answer, { options: DISPOSITION_OPTIONS });

test("the Copilot disposition question round-trips through its builder and parser, and each field has a reject case", () => {
  assert.equal(COPILOT_DISPOSITION_QUESTION_TEMPLATE, buildCopilotDispositionQuestion({ repo: "<owner/name>", pr: "<n>", reviewId: "<review-id>", headSha: "<40-hex>" }));
  assert.deepEqual(parseCopilotDispositionQuestion(dispositionQuestion()), { repo: REPO, pr: 7, reviewId: REVIEW_ID, headSha: HEAD });
  const rejected = [
    dispositionQuestion({ repo: "../fixture" }), dispositionQuestion({ repo: "example/.." }), dispositionQuestion({ repo: "./x" }), dispositionQuestion({ repo: "example" }),
    dispositionQuestion({ pr: 0 }), dispositionQuestion({ pr: "07" }), dispositionQuestion({ pr: "9007199254740993" }),
    dispositionQuestion({ reviewId: "5648696420" }), dispositionQuestion({ reviewId: "PRR_" }), dispositionQuestion({ reviewId: "PRR_a b" }),
    dispositionQuestion({ headSha: "a".repeat(39) }), dispositionQuestion({ headSha: "A".repeat(40) }),
    `${dispositionQuestion()} `, `Please ${dispositionQuestion()}`,
  ];
  for (const text of rejected) assert.equal(parseCopilotDispositionQuestion(text), null, text);
});

test("an exact Yes posts the operator marker comment and leaves the approval directory empty", () => {
  const f = fixture();
  const r = runHook(POST_HOOK, dispositionPayload(), f.env);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /posted the operator disposition/);
  const args = fs.readFileSync(f.out, "utf8");
  assert.ok(args.startsWith(`pr\ncomment\n7\n--repo\n${REPO}\n--body\n`), args);
  const body = args.slice(args.indexOf("--body\n") + 7).trimEnd();
  assert.ok(body.split("\n")[0].includes(REVIEW_ID) && body.split("\n")[0].includes(HEAD), body);
  const marker = parseCopilotBodyDispositionMarker(body);
  assert.deepEqual([marker.reviewId, marker.headSha, marker.operator], [REVIEW_ID, HEAD, true]);
  assert.equal(fs.existsSync(f.dir) ? fs.readdirSync(f.dir).length : 0, 0);
});

test("No, another answer and a near-miss question post nothing; a near miss replies with the template", () => {
  const f = fixture();
  const context = (payload) => JSON.parse(runHook(POST_HOOK, payload, f.env).stdout).hookSpecificOutput.additionalContext;
  assert.match(context(dispositionPayload("No")), /declined/);
  assert.match(context(dispositionPayload("Maybe")), /nothing posted/);
  assert.match(context(askPayload(dispositionQuestion(), "Yes")), /nothing posted/, "other options");
  const near = context(dispositionPayload("Yes", "Approve the Copilot body disposition of PR #7?"));
  assert.ok(near.includes(COPILOT_DISPOSITION_QUESTION_TEMPLATE), near);
  assert.equal(fs.existsSync(f.out), false);
});

test("a failed disposition post names the recovery: ask the question again", () => {
  const f = fixture();
  const r = runHook(POST_HOOK, dispositionPayload(), { ...f.env, DEVLOOPS_GH_COMMAND: "/usr/bin/false" });
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /may still exist on the PR.*Ask the operator the question again/s);
});

// One table over every operator question kind, driven through the hooks and the record readers.
// The row order is the order in which the PostToolUse hook tries the kinds.
const DIFF_TEXT = "diff --git a/x b/x\n";
const DIGEST = createHash("sha256").update(DIFF_TEXT).digest("hex");
const TABLE = [
  {
    id: "hookDiff", prefix: "HOOK-DIFF-ASK-APPROVAL", header: "Hook diff",
    options: [{ label: "Yes", description: "Approve this hook diff" }, { label: "No", description: "Do not approve" }],
    build: buildHookDiffQuestion, facts: { repo: REPO, pr: 7, digest: DIGEST },
    changed: { repo: "example/other", pr: 8, digest: "f".repeat(64) },
    malformed: [(t) => `${t} `, (t) => t.replace("#7", "#07"), (t) => t.replace(DIGEST, DIGEST.slice(1))],
    read: (env, f) => readHookDiffGrant(f, env),
  },
  {
    id: "grant", prefix: "GATE-EXEC-CAP-BRAKES", header: "Grant", options: GRANT_OPTIONS,
    build: buildGrantQuestion, facts: GRANT,
    changed: { gate: "pre_approval_gate", round: 6, repo: "example/other", pr: 8, headSha: OTHER_HEAD },
    malformed: [(t) => `${t} `, (t) => t.replace("round 5", "round 05"), (t) => t.replace("draft_gate", "Draft_gate")],
    read: (env, f) => readRoundGrant(f, env),
  },
  {
    id: "lightTrack", prefix: "GATE-EXEC-PROPORTIONALITY", header: "Light track", options: LT_OPTIONS,
    build: buildLightTrackQuestion, facts: LT,
    changed: { repo: "example/other", targetType: "PR", pr: 10 },
    malformed: [(t) => `${t} `, (t) => t.replace("#9", "#09"), (t) => t.replace("issue", "Issue")],
    read: (env, f) => readLightTrackGrant({ ...f, number: f.pr }, env),
  },
  {
    id: "disposition", prefix: "COPILOT-STATE-BODY-DISPOSITION-RECORD", header: "Disposition", options: DISPOSITION_OPTIONS,
    build: buildCopilotDispositionQuestion, facts: { repo: REPO, pr: 7, reviewId: REVIEW_ID, headSha: HEAD },
    malformed: [(t) => `${t} `, (t) => t.replace("#7", "#07"), (t) => t.replace(REVIEW_ID, "R_1"), (t) => t.replace(HEAD, HEAD.slice(1))],
    read: null, // a posted marker comment is the only record
  },
  {
    id: "approval", prefix: "MERGE-ASK-APPROVAL", header: "Merge", options: YES_NO,
    build: buildApprovalQuestion, facts: { repo: REPO, pr: 7, headSha: HEAD, patchId: PATCH },
    changed: { repo: "example/other", pr: 8, headSha: OTHER_HEAD, patchId: OTHER_PATCH },
    malformed: [(t) => `${t} `, (t) => t.replace("#7", "#07"), (t) => t.replace(HEAD, HEAD.slice(1))],
    // The reader takes the comment that cites a record: here one that names the current head and patch-id.
    read: (env, f, id) => {
      const { comments, refusals } = filter(env, [comment(id, f.headSha, f.patchId)], { repo: f.repo, pr: f.pr, currentHeadSha: f.headSha, currentPatchId: f.patchId });
      return { granted: comments.length === 1, refusals };
    },
  },
  {
    id: "operator", prefix: "ARTIFACT-TRIAGE-START-ORDER", header: "Approve",
    options: [{ label: "Yes", description: "Approve this action" }, { label: "No", description: "Do not approve" }],
    build: ({ repo, pr }) => buildStartQuestion({ repo, issue: pr }), facts: { repo: REPO, pr: 7 },
    changed: { repo: "example/other", pr: 8 },
    malformed: [(t) => `${t} `, (t) => t.replace("#7", "#07")],
    read: (env, f) => readOperatorYes(buildStartQuestion({ repo: f.repo, issue: f.pr }), env),
  },
];
const READERS = TABLE.filter((row) => row.read);
const rowPayload = (row, text = row.build(row.facts), answer = "Yes") => askPayload(text, answer, { options: row.options, header: row.header });
const rowRecord = (env, row, facts = row.facts) => writeApprovalRecord({ approval: { ...facts, headSha: facts.headSha ?? null, question: row.build(facts), answer: "Yes" }, session: "s1" }, env);
function tableFixture() {
  const f = ltFixture();
  const repo = path.join(f.root, "repo");
  fs.mkdirSync(path.join(repo, "tmp", "hook-diffs"), { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: repo, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  fs.writeFileSync(path.join(repo, "tmp", "hook-diffs", `${DIGEST}.diff`), DIFF_TEXT);
  f.env.CLAUDE_PROJECT_DIR = repo;
  return f;
}
const postContext = (f, payload) => {
  const r = runHook(POST_HOOK, payload, f.env);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
};

test("the table has one row for each question kind, in the pinned order", () => {
  assert.deepEqual(ASK_KINDS.map(({ id }) => id), TABLE.map(({ id }) => id));
});

test("every question kind: the exact form is accepted and a changed spelling records and posts nothing", () => {
  for (const row of TABLE) {
    const f = tableFixture();
    for (const change of row.malformed) {
      postContext(f, rowPayload(row, change(row.build(row.facts))));
      assert.deepEqual([recordFiles(f), ghLog(f)], [[], ""], `${row.id}: ${change(row.build(row.facts))}`);
    }
    const said = postContext(f, rowPayload(row));
    assert.ok(said.startsWith(`${row.prefix}: `), said);
    assert.equal(recordFiles(f).length, row.read ? 1 : 0, row.id);
    if (row.read) assert.equal(row.read(f.env, row.facts, recordFiles(f)[0].slice(0, -5)).granted, true, row.id);
    else assert.ok(ghLog(f).includes(`review=${REVIEW_ID} head=${HEAD} operator`), row.id);
  }
});

test("every record kind: each changed field and each record of another kind is refused", () => {
  for (const row of READERS) {
    for (const [field, value] of Object.entries(row.changed)) {
      const f = fixture();
      const { id } = rowRecord(f.env, row, { ...row.facts, [field]: value });
      assert.equal(row.read(f.env, row.facts, id).granted, false, `${row.id}: ${field}`);
    }
    for (const other of READERS.filter((o) => o !== row)) {
      const f = fixture();
      // Same repo, PR and head as the reader asks for, so only the kind of the question can refuse it.
      const { repo, pr, headSha } = row.facts;
      const { id } = rowRecord(f.env, other, { ...other.facts, repo, pr, ...(headSha && { headSha }) });
      const result = row.read(f.env, row.facts, id);
      assert.equal(result.granted, false, `${row.id} reads a ${other.id} record`);
      if (row.id === "approval") assert.match(result.refusals[0], /signed question is not the merge approval question/, other.id);
      else assert.equal(result.keyProblem, null, other.id);
    }
  }
});

// A later head is a changed `headSha`; the hook diff binds content instead, and the light track binds neither.
// A signed record has no time bound; the one time-bound grant is the merge-owner grant.
test("every record kind: a later head or diff and a withdrawn record are refused without a write", () => {
  const LATER = { hookDiff: { digest: "f".repeat(64) }, grant: { headSha: OTHER_HEAD }, lightTrack: null, approval: { headSha: OTHER_HEAD, patchId: OTHER_PATCH } };
  for (const row of READERS) {
    const f = fixture();
    const { id } = rowRecord(f.env, row);
    const refused = (facts, label) => {
      const before = fs.readdirSync(f.dir).sort();
      const result = row.read(f.env, facts, id);
      assert.equal(result.granted, false, `${row.id}: ${label}`);
      assert.deepEqual(fs.readdirSync(f.dir).sort(), before, `${row.id}: ${label} wrote`);
      if (row.id === "approval") assert.ok(result.refusals[0].includes(ASK_APPROVAL_RECOVERY), result.refusals[0]);
    };
    if (LATER[row.id]) refused({ ...row.facts, ...LATER[row.id] }, "later");
    fs.rmSync(path.join(f.dir, `${id}.json`));
    refused(row.facts, "withdrawn");
  }
  const f = fixture();
  plant(f, "0".repeat(32), 60_000);
  assert.equal(consume(f), false, "an expired merge-owner grant");
  assert.equal(consume(f), false, "a withdrawn merge-owner grant");
});

test("every question kind: an answer filled in early is denied with the recovery text", () => {
  for (const row of TABLE) {
    const f = fixture();
    const { tool_input } = rowPayload(row);
    const denied = runHook(ANSWERS_GUARD, { tool_name: "AskUserQuestion", tool_input: { ...tool_input, answers: { [row.build(row.facts)]: "Yes" } }, cwd: f.root }, f.env);
    assert.equal(decision(denied), "deny", row.id);
    assert.ok(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason.startsWith("MERGE-ASK-APPROVAL: the approval question must be answered in the dialog. This call carries a pre-filled `answers` entry, which no agent may supply. Ask the approval question again without `answers`."), row.id);
  }
});

test("a near miss that fits two question kinds gets the reply of the earlier row", () => {
  for (const [prefix, text] of [
    ["HOOK-DIFF-ASK-APPROVAL", "Approve the hook diff merge of PR #7?"],
    ["GATE-EXEC-CAP-BRAKES", "Grant one more round to merge PR #7?"],
    ["GATE-EXEC-PROPORTIONALITY", "Approve the light track merge of PR #7?"],
    ["COPILOT-STATE-BODY-DISPOSITION-RECORD", "Record the Copilot body disposition and merge PR #7?"],
  ]) {
    const said = postContext(fixture(), askPayload(text, "Yes"));
    assert.ok(said.startsWith(`${prefix}: `), said);
  }
});

// ARTIFACT-TRIAGE-START-ORDER: the start and filing questions share one signed record kind and one reader.
const DRAFTS = "# drafts\n";
const DRAFTS_DIGEST = createHash("sha256").update(DRAFTS).digest("hex");
const OPERATOR_OPTIONS = [{ label: "Yes", description: "Approve this action" }, { label: "No", description: "Do not approve" }];
const startQuestion = (over = {}) => buildStartQuestion({ repo: REPO, issue: 7, ...over });
const filingQuestion = (over = {}) => buildFilingQuestion({ repo: REPO, digest: DRAFTS_DIGEST, ...over });
const operatorPayload = (text, answer = "Yes", over = {}) => askPayload(text, answer, { options: OPERATOR_OPTIONS, header: "Approve", ...over });
const operatorRecord = (env, text) => writeApprovalRecord({ approval: extractYesAnswer(operatorPayload(text), "operator"), session: "s1" }, env);
// A git checkout that holds the drafts file, so the hook finds the main checkout.
function draftsFixture(content = DRAFTS) {
  const f = fixture();
  execFileSync("git", ["init", "-q", f.root]);
  fs.mkdirSync(path.join(f.root, "tmp", "issue-drafts"), { recursive: true });
  fs.writeFileSync(path.join(f.root, "tmp", "issue-drafts", `${DRAFTS_DIGEST}.md`), content);
  f.env.CLAUDE_PROJECT_DIR = f.root;
  return f;
}

test("the start and filing questions parse only in their exact form", () => {
  assert.equal(START_QUESTION_TEMPLATE, "Approve start of <owner/name> issue #<n>?");
  assert.equal(FILING_QUESTION_TEMPLATE, "Approve filing for <owner/name> of tmp/issue-drafts/<64-hex>.md?");
  assert.deepEqual(parseOperatorQuestion(startQuestion()), { kind: "start", repo: REPO, pr: 7, headSha: null, patchId: null });
  assert.deepEqual(parseOperatorQuestion(filingQuestion()), { kind: "filing", repo: REPO, digest: DRAFTS_DIGEST, pr: null, headSha: null, patchId: null });
  for (const text of [
    startQuestion({ issue: 0 }), startQuestion({ issue: "07" }), startQuestion({ issue: 2 ** 60 }), startQuestion({ repo: "./x" }), startQuestion({ repo: "a/.." }),
    startQuestion({ repo: "a" }), ` ${startQuestion()}`, `${startQuestion()} `, startQuestion().slice(0, -1), startQuestion().replace("issue", "PR"),
    filingQuestion({ digest: "a".repeat(63) }), filingQuestion({ digest: "A".repeat(64) }), filingQuestion({ repo: "./x" }), `${filingQuestion()} Also merge.`,
    filingQuestion().replace("issue-drafts", "other"), question(), 7, null,
  ]) assert.equal(parseOperatorQuestion(text), null, String(text));
});

for (const [kind, text] of [["start", startQuestion()], ["filing", filingQuestion()]]) {
  test(`${kind}: an exact Yes writes one signed record and posts nothing`, () => {
    const f = draftsFixture();
    const r = runHook(POST_HOOK, operatorPayload(text), f.env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(hookText(r), /ARTIFACT-TRIAGE-START-ORDER: recorded the yes answer/);
    assert.equal(recordFiles(f).length, 1);
    assert.equal(fs.existsSync(f.out), false, "no gh call");
    assert.doesNotMatch(hookText(r), /[0-9a-f]{64}\.json/u);
    assert.deepEqual(readOperatorYes(text, f.env), { granted: true, keyProblem: null });
    if (kind === "filing") assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, recordFiles(f)[0]), "utf8")).pr, null);
  });

  test(`${kind}: no, another answer, a near miss and a changed option record nothing and name the reason`, () => {
    const [yes, no] = OPERATOR_OPTIONS;
    for (const [payload, reason] of [
      [operatorPayload(text, "No"), /operator declined/],
      [operatorPayload(text, "yes"), /not exactly "Yes"/],
      [operatorPayload(text, "Yes, but wait"), /not exactly "Yes"/],
      [operatorPayload(text, "Yes", { options: [{ ...yes, description: "Approve" }, no] }), /not exactly "Yes"/],
      [operatorPayload(text, "Yes", { options: [{ ...yes, preview: "x" }, no] }), /not exactly "Yes"/],
      [operatorPayload(text, "Yes", { multiSelect: true }), /not exactly "Yes"/],
      [operatorPayload(`${text} `), /does not equal/],
      [{ ...operatorPayload(text), tool_response: { answers: null } }, /no string answer/],
    ]) {
      const f = draftsFixture();
      const r = runHook(POST_HOOK, payload, f.env);
      assert.match(hookText(r), /ARTIFACT-TRIAGE-START-ORDER: nothing recorded/, String(reason));
      assert.match(hookText(r), reason);
      assert.deepEqual(recordFiles(f), []);
      assert.equal(fs.existsSync(f.out), false);
    }
  });

  test(`${kind}: the answers guard denies a prefilled answer`, () => {
    const f = fixture();
    const q = { question: text, options: OPERATOR_OPTIONS, multiSelect: false };
    const call = (tool_input) => runHook(ANSWERS_GUARD, { tool_name: "AskUserQuestion", tool_input, cwd: f.root }, f.env);
    assert.equal(decision(call({ questions: [q], answers: { [text]: "Yes" } })), "deny");
    assert.equal(decision(call({ questions: [q] })), "allow");
  });

  test(`${kind}: a key problem records nothing and names the key recovery`, () => {
    const f = draftsFixture();
    const real = path.join(f.root, "real");
    fs.mkdirSync(real, { mode: 0o700 });
    fs.symlinkSync(real, f.dir);
    const out = hookText(runHook(POST_HOOK, operatorPayload(text), f.env));
    assert.match(out, /nothing recorded/);
    assert.ok(out.includes(ASK_APPROVAL_KEY_RECOVERY));
    assert.deepEqual(fs.readdirSync(real), []);
    // The reader fails closed on a loose key, also with a valid record.
    const g = fixture();
    operatorRecord(g.env, text);
    fs.chmodSync(path.join(g.dir, ".key"), 0o644);
    const read = readOperatorYes(text, g.env);
    assert.equal(read.granted, false);
    assert.match(read.keyProblem, /not a private regular file/);
  });
}

test("filing: a changed or missing drafts file records nothing", () => {
  const changed = draftsFixture(`${DRAFTS}edited\n`);
  const missing = draftsFixture();
  fs.rmSync(path.join(missing.root, "tmp", "issue-drafts", `${DRAFTS_DIGEST}.md`));
  for (const [f, reason] of [[changed, /does not hash to the digest/], [missing, /ENOENT/]]) {
    const out = hookText(runHook(POST_HOOK, operatorPayload(filingQuestion()), f.env));
    assert.match(out, /nothing recorded/);
    assert.match(out, reason);
    assert.match(out, /Write the drafts file again, named by the sha256 of its bytes, and ask with the new name\./);
    assert.deepEqual(recordFiles(f), []);
  }
});

test("a question about an unrelated start or filing gets no hook output", () => {
  for (const text of ["Approve start of the database migration?", ""]) {
    const f = draftsFixture();
    const r = runHook(POST_HOOK, operatorPayload(text), f.env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", text);
    assert.deepEqual(recordFiles(f), []);
  }
});

test("a near miss that names an issue by number, slug or word gets the templates and no record", () => {
  for (const text of ["Approve start of o/r 7?", "Approve start of o/r #7?", "Approve filing for o/r of tmp/drafts/x.md?", "Approve the start of issue 7?"]) {
    const f = draftsFixture();
    const out = hookText(runHook(POST_HOOK, operatorPayload(text), f.env));
    assert.match(out, /does not equal the start or filing template/, text);
    assert.ok(out.includes(START_QUESTION_TEMPLATE), text);
    assert.deepEqual(recordFiles(f), []);
  }
});

test("a start near miss yields to the light-track and merge outcomes, and an exact start question does not", () => {
  for (const [text, expected] of [
    ["Approve start of the light track for o/r issue 7?", /GATE-EXEC-PROPORTIONALITY: light track not recorded/],
    ["Approve start of the merge of PR #7 for issue 7?", /MERGE-ASK-APPROVAL: no approval recorded/],
    [startQuestion({ repo: "o/light-track" }), /ARTIFACT-TRIAGE-START-ORDER: nothing recorded/],
  ]) {
    const f = draftsFixture();
    assert.match(hookText(runHook(POST_HOOK, operatorPayload(text, "No"), f.env)), expected, text);
    assert.deepEqual(recordFiles(f), []);
  }
});

test("a start question without a yes leaves the feedback of an exact merge question in the same call", () => {
  const f = draftsFixture();
  const payload = operatorPayload(startQuestion(), "No");
  const merge = askPayload(question(), "No");
  payload.tool_input.questions.push(...merge.tool_input.questions);
  Object.assign(payload.tool_response.answers, merge.tool_response.answers);
  assert.match(hookText(runHook(POST_HOOK, payload, f.env)), /MERGE-ASK-APPROVAL: the operator declined the approval/);
  assert.deepEqual(recordFiles(f), []);
});

test("a signed record counts for its own question only, and every other reader refuses it", () => {
  const other = "e".repeat(64);
  const questions = [startQuestion(), startQuestion({ issue: 8 }), startQuestion({ repo: "example/other" }), filingQuestion(), filingQuestion({ digest: other }), filingQuestion({ repo: "example/other" })];
  for (const signed of [startQuestion(), filingQuestion()]) {
    const f = fixture();
    const { id } = operatorRecord(f.env, signed);
    for (const asked of questions) assert.equal(readOperatorYes(asked, f.env).granted, asked === signed, `${signed} -> ${asked}`);
    assert.equal(readRoundGrant({ ...GRANT }, f.env).granted, false);
    assert.equal(lightGranted(f.env, { number: 7 }).granted, false);
    assert.equal(readHookDiffGrant({ repo: REPO, pr: 7, digest: DRAFTS_DIGEST }, f.env).granted, false);
    const merge = filter(f.env, [comment(id, HEAD, null)], { currentPatchId: null });
    assert.equal(merge.comments.length, 0, "the merge reader refuses it");
  }
  // The other record kinds grant no start and no filing, and a machine without a record or key grants nothing.
  const g = fixture();
  ask(g.env);
  grantRecord(g.env);
  ltRecord(g.env, { pr: 7 });
  writeApprovalRecord({ approval: extractYesAnswer(askPayload(buildHookDiffQuestion({ repo: REPO, pr: 7, digest: DRAFTS_DIGEST }), "Yes", { options: [{ label: "Yes", description: "Approve this hook diff" }, { label: "No", description: "Do not approve" }] }), "hookDiff") }, g.env);
  for (const asked of [startQuestion(), filingQuestion(), question(), "text"]) assert.equal(readOperatorYes(asked, g.env).granted, false, asked);
  assert.deepEqual(readOperatorYes(startQuestion(), fixture().env), { granted: false, keyProblem: null });
});
