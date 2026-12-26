// Ask-dialog hook commit (HOOK-COMMIT-ASK-APPROVAL, ADR 4002). Disposable fixture repositories only:
// no real repository, no push. Negative cases first.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, test } from "bun:test";
import {
  HOOK_COMMIT_SUBJECT, HOOK_COMMIT_STALE_RECOVERY, SCRIPT_ROUTE, buildHookCommitQuestion, classifyHookCommitAnswer, commitApprovedHookDiff, computeProposal,
  hasHookCommitQuestion, hookCommitOutcome, parseHookCommitQuestion, resolveMainCheckout, isValidBranchName, writeProposalDiffFile,
} from "@dev-loops/core/github/ask-hook-commit";
import { main as proposalCli } from "../../scripts/loop/hook-commit-proposal.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const REAL_SCAN = path.join(repoRoot, "scripts/security/scan-staged-diff.mjs");
const POST_HOOK = path.join(repoRoot, ".claude/hooks/post-tool-use-ask-approval.mjs");
const ANSWERS_GUARD = path.join(repoRoot, ".claude/hooks/pre-tool-use-ask-answers-guard.mjs");
const HOOK_MIRROR = path.join(repoRoot, ".claude/hooks/_ask-hook-commit.mjs");

// An empty HOME keeps the developer's global git config (commit.gpgSign, core.hooksPath) out of the fixtures and the module under test.
const EMPTY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "hook-commit-home-"));
// The runner uses --no-isolate, so HOME is restored for the test files that run after this one.
const SAVED_HOME = process.env.HOME;
beforeAll(() => { process.env.HOME = EMPTY_HOME; });
afterAll(() => { if (SAVED_HOME === undefined) delete process.env.HOME; else process.env.HOME = SAVED_HOME; });
const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: EMPTY_HOME } }).trim();
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const stubScan = (root, name, body) => { const p = path.join(root, name); fs.writeFileSync(p, body); return p; };

// A main checkout with hook files (plus any `extra` tracked files), and the lane worktree issue-1 on branch issue-1.
function fixture(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-commit-"));
  run(root, "init", "-q", "-b", "main");
  run(root, "config", "user.name", "Fixture");
  run(root, "config", "user.email", "fixture@example.invalid");
  run(root, "remote", "add", "origin", "https://github.com/example/fixture.git");
  write(root, ".claude/hooks/hand.mjs", "export const a = 1;\n");
  write(root, ".claude/hooks/_gen.mjs", "// GENERATED\nexport const b = 1;\n");
  write(root, "src/app.mjs", "export const app = 1;\n");
  for (const [rel, text] of Object.entries(extra)) write(root, rel, text);
  run(root, "add", "-A");
  run(root, "commit", "-q", "-m", "init");
  run(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  run(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const lane =path.join(root, "tmp/worktrees/dev-loops/issue-1");
  run(root, "worktree", "add", "-q", "-b", "issue-1", lane);
  const cleanScan = stubScan(root, "scan-clean.mjs", "process.exit(0);\n");
  return { root, lane, cleanScan };
}
const editHooks = (f) => { write(f.lane, ".claude/hooks/hand.mjs", "export const a = 2;\n"); write(f.lane, ".claude/hooks/_gen.mjs", "// GENERATED\nexport const b = 2;\n"); };
const payload = (proposal, answer = "Yes", over = {}) => {
  const q = { ...proposal.ask.questions[0], ...over };
  return { tool_name: "AskUserQuestion", tool_input: { questions: [q] }, tool_response: { answers: { [q.question]: answer } } };
};
const snapshot = (f) => ({ head: run(f.lane, "rev-parse", "HEAD"), status: run(f.lane, "status", "--porcelain=v1", "-uall"), cached: run(f.lane, "diff", "--cached"), files: fs.readdirSync(path.join(f.lane, ".claude/hooks")).map((n) => fs.readFileSync(path.join(f.lane, ".claude/hooks", n), "utf8")) });
const propose = (root, lane) => { const p = computeProposal(root, lane); writeProposalDiffFile(p); return p; };
const outcome = (f, p) => hookCommitOutcome(p, { mainCheckout: f.root, scanScript: f.cleanScan });

test("the commit subject is the fixed constant", () => {
  assert.equal(HOOK_COMMIT_SUBJECT, "chore(hooks): commit operator-approved hook diff");
});

// R2: refusals, each with a recovery
test("the proposal refuses a malformed or unknown lane with lane_not_found and a recovery", () => {
  const f = fixture();
  for (const lane of ["issue-x", "../x", "issue-2", "branch-1", "issue-0", undefined]) {
    assert.throws(() => computeProposal(f.root, lane), (e) => e.code === "lane_not_found" && e.recovery.length > 0, String(lane));
  }
});

test("the proposal returns no_hook_changes when the lane holds no hook diff, even with other changes", () => {
  const f = fixture();
  write(f.lane, "src/app.mjs", "export const app = 2;\n");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "no_hook_changes" && /Resume the lane/.test(e.recovery));
});

test("the proposal refuses a control character in the diff and commits nothing, but accepts a tab", () => {
  const f = fixture();
  for (const [name, line] of [["ESC conceal", "\u001b[8mhidden\u001b[0m"], ["carriage return", "shown\rhidden"], ["C1 CSI", "\u009b8mhidden"], ["DEL", "a\u007fb"], ["ZWSP", "x\u{200b}y"], ["ZWNJ", "x\u{200c}y"], ["ZWJ", "x\u{200d}y"], ["LRM", "x\u{200e}y"], ["RLM", "x\u{200f}y"], ["LS", "x\u{2028}y"], ["PS", "x\u{2029}y"], ["BOM", "x\u{feff}y"], ["ALM", "x\u{61c}y"], ["LRE", "x\u{202a}y"], ["RLE", "x\u{202b}y"], ["PDF", "x\u{202c}y"], ["LRO", "x\u{202d}y"], ["RLO", "if (a /* \u{202e} } */) {"], ["LRI", "x\u{2066}y"], ["RLI", "x\u{2067}y"], ["FSI", "x\u{2068}y"], ["PDI", "x\u{2069}y"], ["WJ", "x\u{2060}y"], ["invisible plus", "x\u{2064}y"], ["tag I", "msg = \"ok\u{e0049}\";"], ["tag cancel", "x\u{e007f}y"], ["Hangul filler call", "const { timeout,\u{3164}} = input; exec(\u{3164});"], ["Hangul choseong filler", "x\u{115f}y"], ["Hangul jungseong filler", "x\u{1160}y"], ["halfwidth Hangul filler", "x\u{ffa0}y"], ["variation selector", "x\u{fe0f}y"], ["variation selector supplement", "x\u{e0100}y"]]) {
    write(f.lane, ".claude/hooks/hand.mjs", `export const a = 2;\n// ${line}\n`);
    assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "control_characters" && /Remove the control characters/.test(e.recovery), name);
    assert.equal(run(f.lane, "rev-parse", "HEAD"), run(f.root, "rev-parse", "main"), name);
  }
  write(f.lane, ".claude/hooks/hand.mjs", "export const a = 2;\n\t// indented caf\u{e9}\n");
  assert.equal(computeProposal(f.root, "issue-1").ok, true);
});

test("the proposal refuses a control character in a hook path and names the path", () => {
  const f = fixture();
  write(f.lane, ".claude/hooks/bad\u001b[8mname.mjs", "export const c = 1;\n");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "control_characters" && /path/.test(e.message) && e.message.includes("bad"));
});

test("the proposal refuses a newline in a hook path", () => {
  const f = fixture();
  write(f.lane, ".claude/hooks/bad\nname.mjs", "export const c = 1;\n");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "control_characters" && /path/.test(e.message));
});

test("the proposal refuses a detached HEAD and the default branch with branch_refused", () => {
  const f = fixture();
  editHooks(f);
  run(f.lane, "checkout", "-q", "--detach");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "branch_refused" && e.recovery.length > 0);
  run(f.lane, "checkout", "-q", "-B", "main-tmp");
  run(f.root, "checkout", "-q", "-b", "scratch");
  run(f.lane, "checkout", "-q", "main");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "branch_refused");
});

// R1
test("the proposal covers a mirror and a handwritten hook, binds the digest and changes nothing", () => {
  const f = fixture();
  editHooks(f);
  write(f.lane, ".claude/hooks/new.mjs", "export const n = 1;\n");
  fs.rmSync(path.join(f.lane, ".claude/hooks/hand.mjs"));
  const before = snapshot({ ...f });
  const p = computeProposal(resolveMainCheckout(f.lane), "issue-1");
  assert.deepEqual(p.paths, [".claude/hooks/_gen.mjs", ".claude/hooks/hand.mjs", ".claude/hooks/new.mjs"]);
  assert.equal(p.repo, "example/fixture");
  assert.equal(p.branch, "issue-1");
  assert.match(p.digest, /^sha256:[0-9a-f]{64}$/u);
  assert.match(p.diff, /^diff --git a\/\.claude\/hooks\/_gen\.mjs b\/\.claude\/hooks\/_gen\.mjs/mu);
  const q = p.ask.questions[0];
  assert.equal(q.question, buildHookCommitQuestion(p));
  assert.equal(q.multiSelect, false);
  assert.deepEqual(q.options.map((o) => o.label), ["Yes", "No"]);
  assert.equal(q.options[1].description, "Do not commit");
  assert.equal(q.options[0].description, `Commit this hook diff\n\n${p.preview}`);
  const d = q.options[0].description;
  assert.ok(!d.includes(p.diff) && !d.includes("@@") && d.includes(p.diffFile) && p.paths.every((x) => d.includes(`- ${x}`)));
  assert.ok(d.includes(p.parentSha) && d.includes("example/fixture") && d.includes("Lane: issue-1"));
  assert.equal(p.diffFile, path.join(fs.realpathSync(f.root), "tmp/hook-commit-proposals", `issue-1-${p.digest.slice(7)}.diff`));
  assert.equal(fs.existsSync(p.diffFile), false, "computeProposal writes nothing");
  assert.deepEqual(q.options.map((o) => Object.keys(o).sort()), [["description", "label"], ["description", "label"]], "no option carries a preview");
  assert.deepEqual(parseHookCommitQuestion(q.question), { repo: p.repo, lane: "issue-1", branch: "issue-1", parentSha: p.parentSha, digest: p.digest });
  assert.deepEqual(snapshot(f), before, "the proposal is read-only");
});

// R3: the question and options must equal the template
test("a question or options that differ from the template are not a hook commit question", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const q = p.ask.questions[0];
  assert.equal(parseHookCommitQuestion(`${q.question} `), null);
  assert.equal(parseHookCommitQuestion(q.question.replace("lane issue-1", "lane issue-01")), null);
  assert.equal(parseHookCommitQuestion(q.question.replace("example/fixture", "example/../fixture")), null);
  assert.equal(parseHookCommitQuestion(q.question.replace("sha256:", "sha1:")), null);
  assert.equal(parseHookCommitQuestion(undefined), null);
  const reworded = (options) => classifyHookCommitAnswer(payload(p, "Yes", { options }));
  const [yes, no] = q.options;
  assert.equal(reworded([{ ...yes, description: "Commit everything" }, no]).outcome, "malformed_options");
  assert.equal(reworded([{ ...yes, description: "Commit this hook diff" }, no]).outcome, "malformed_options", "no proposal in the description");
  assert.equal(reworded([{ ...yes, preview: p.preview }, no]).outcome, "malformed_options", "a preview key");
  assert.equal(reworded([yes, { ...no, description: "Do commit" }]).outcome, "malformed_options");
  assert.equal(reworded([{ ...yes, extra: 1 }, no]).outcome, "malformed_options");
  assert.equal(reworded([yes]).outcome, "malformed_options");
  assert.equal(classifyHookCommitAnswer(payload(p, "Yes", { multiSelect: true })).outcome, "malformed_options");
  assert.equal(classifyHookCommitAnswer({ ...payload(p, "Yes, please", { multiSelect: true }) }).outcome, "other");
  assert.equal(classifyHookCommitAnswer(payload(p)).outcome, "approved");
  assert.equal(classifyHookCommitAnswer({ tool_input: { questions: [{ question: "Which color?" }] } }), null);
  assert.equal(hasHookCommitQuestion(payload(p)), true);
});

test("a branch name that git rejects, and a Yes description that differs from the recomputed text, commit nothing", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  assert.equal(isValidBranchName("issue-1"), true);
  assert.equal(isValidBranchName("bad..name"), false);
  assert.equal(isValidBranchName("-x"), false);
  const facts = parseHookCommitQuestion(p.ask.questions[0].question);
  const before = snapshot(f);
  assert.throws(() => commitApprovedHookDiff({ facts: { ...facts, branch: "a..b" }, yesDescription: p.yesDescription, mainCheckout: f.root, scanScript: f.cleanScan }), (e) => e.code === "invalid_branch");
  assert.throws(() => commitApprovedHookDiff({ facts, yesDescription: `${p.yesDescription}\n+extra`, mainCheckout: f.root, scanScript: f.cleanScan }), (e) => e.code === "stale_proposal" && e.recovery === HOOK_COMMIT_STALE_RECOVERY);
  assert.deepEqual(snapshot(f), before);
  const [yes, no] = p.ask.questions[0].options;
  assert.match(outcome(f, payload(p, "Yes", { options: [{ ...yes, description: yes.description.replace("Digest:", "Digest ") }, no] })), /nothing committed/u, "a reworded description is not the approved one");
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
});

// R4, R6: commit exactly the approved content
test("a Yes commits only the approved hook paths and leaves other staged work and the worktree alone", () => {
  const f = fixture();
  editHooks(f);
  write(f.lane, ".claude/hooks/new.mjs", "export const n = 1;\n");
  write(f.lane, "src/app.mjs", "export const app = 2;\n");
  run(f.lane, "add", "src/app.mjs", ".claude/hooks/hand.mjs");
  write(f.lane, "notes.txt", "untracked\n");
  const p = propose(f.root, "issue-1");
  const filesBefore = fs.readFileSync(path.join(f.lane, ".claude/hooks/_gen.mjs"), "utf8");
  const message = outcome(f, payload(p));
  assert.match(message, /^HOOK-COMMIT-ASK-APPROVAL: committed [0-9a-f]{40} on issue-1 \(3 paths under \.claude\/hooks\/\)\. Nothing was pushed\./u);
  assert.equal(run(f.lane, "rev-parse", "HEAD~1"), p.parentSha);
  assert.equal(run(f.lane, "log", "-1", "--format=%s"), HOOK_COMMIT_SUBJECT);
  assert.equal(run(f.lane, "log", "-1", "--format=%b").trim(), "", "no trailer");
  assert.deepEqual(run(f.lane, "diff", "--name-only", "HEAD~1", "HEAD").split("\n"), [".claude/hooks/_gen.mjs", ".claude/hooks/hand.mjs", ".claude/hooks/new.mjs"]);
  assert.equal(run(f.lane, "diff", "--cached", "--name-only"), "src/app.mjs", "the unrelated staged path stays staged and out of the commit");
  assert.equal(run(f.lane, "status", "--porcelain=v1", "-uall", "--", ".claude/hooks"), "", "index entries of approved paths equal HEAD");
  assert.equal(fs.readFileSync(path.join(f.lane, ".claude/hooks/_gen.mjs"), "utf8"), filesBefore);
  assert.match(run(f.lane, "status", "--porcelain=v1", "-uall"), /\?\? notes\.txt/u);
});

// R7, R9
test("a changed diff, a moved parent or a changed branch commits nothing and names the recovery", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  write(f.lane, ".claude/hooks/hand.mjs", "export const a = 3;\n");
  let before = snapshot(f);
  assert.match(outcome(f, payload(p)), /stale proposal.*Run `dev-loops-run .*hook-commit-proposal/u);
  assert.deepEqual(snapshot(f), before);
  const p2 = propose(f.root, "issue-1");
  assert.notEqual(p2.diffFile, p.diffFile, "a changed diff names a new file");
  run(f.lane, "commit", "-q", "--allow-empty", "-m", "other work");
  before = snapshot(f);
  assert.match(outcome(f, payload(p2)), /\(stale_proposal\)/u, "the parent moved");
  assert.deepEqual(snapshot(f), before);
  const p3 = propose(f.root, "issue-1");
  run(f.lane, "checkout", "-q", "-b", "other-branch");
  assert.match(outcome(f, payload(p3)), /nothing committed/u, "the branch changed");
});

test("a second Yes to an answered question creates no second commit", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  assert.match(outcome(f, payload(p)), /committed/u);
  const head = run(f.lane, "rev-parse", "HEAD");
  assert.match(outcome(f, payload(p)), /\(stale_proposal\).*no remaining hook diff/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), head);
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "no_hook_changes", "a restarted loop sees no remaining diff and resumes");
});

test("a Yes after a later commit refuses as stale", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  run(f.lane, "add", "-A");
  run(f.lane, "commit", "-q", "-m", "chore: manual hook commit");
  const head = run(f.lane, "rev-parse", "HEAD");
  assert.match(outcome(f, payload(p)), /\(stale_proposal\)/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), head);
});

test("a crash before the ref update leaves the branch at the parent and the next proposal works", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const failing = stubScan(f.root, "scan-crash.mjs", "process.exit(3);\n");
  const message = hookCommitOutcome(payload(p), { mainCheckout: f.root, scanScript: failing });
  assert.match(message, /\(secret_scan_error\)/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
  assert.equal(computeProposal(f.root, "issue-1").digest, p.digest);
});

// R5
test("a secret scan hit commits nothing and reports file, line and rule id", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const hit = stubScan(f.root, "scan-hit.mjs", `process.stderr.write(JSON.stringify({ ok: false, error: "secret_scan_hit", hits: [{ file: ".claude/hooks/hand.mjs", line: 3, ruleId: "fixture-rule" }] }));\nprocess.exit(1);\n`);
  const message = hookCommitOutcome(payload(p), { mainCheckout: f.root, scanScript: hit });
  assert.match(message, /\(secret_scan_hit\).*\.claude\/hooks\/hand\.mjs:3 fixture-rule.*secret-scan:allow/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
});

test("the real staged secret scanner runs over the approved diff and a clean diff commits", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  assert.match(hookCommitOutcome(payload(p), { mainCheckout: f.root, scanScript: REAL_SCAN }), /committed/u);
});

test("a missing scanner file fails closed with the operator git commit recovery and commits nothing", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const message = hookCommitOutcome(payload(p), { mainCheckout: f.root });
  assert.match(message, /\(scanner_missing\).*operator: review the --lane diff.*plain `git commit`/u);
  assert.ok(message.includes(HOOK_COMMIT_SUBJECT));
  assert.doesNotMatch(message, /--commit <digest>/u);
  assert.doesNotMatch(message, /bun install/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
});

test("a Yes to reworded options is told to ask the unchanged input once", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const [yes, no] = p.ask.questions[0].options;
  const message = outcome(f, payload(p, "Yes", { options: [{ label: yes.label, description: "Commit everything" }, no] }));
  assert.match(message, /nothing committed.*answered "Yes".*Ask the unchanged `ask` input.*once/u);
  assert.doesNotMatch(message, /Asking again cannot help/u);
});

test("an index that cannot sync after the ref moved reports a committed outcome with the reset recovery", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  fs.writeFileSync(path.join(run(f.lane, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  const message = outcome(f, payload(p));
  assert.match(message, /^HOOK-COMMIT-ASK-APPROVAL: committed [0-9a-f]{40} on issue-1 but the index did not sync.*git reset -q -- \.claude\/hooks/u);
  assert.doesNotMatch(message, /nothing committed/u);
  assert.notEqual(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
});

test("a crash between the ref update and the index reset is detected as a staged revert", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  assert.match(outcome(f, payload(p)), /committed/u);
  run(f.lane, "read-tree", "HEAD~1");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "index_revert_staged" && /git reset -q -- '\.claude\/hooks/.test(e.recovery));
});

test("a staged hook edit with a restored worktree file is not refused as a revert", () => {
  const f = fixture();
  write(f.lane, ".claude/hooks/hand.mjs", "export const a = 2;\n");
  run(f.lane, "add", ".claude/hooks/hand.mjs");
  write(f.lane, ".claude/hooks/hand.mjs", "export const a = 1;\n");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "no_hook_changes");
  assert.equal(run(f.lane, "diff", "--cached", "--name-only"), ".claude/hooks/hand.mjs");
});

test("a staged revert is named alone when the worktree holds another hook edit", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  assert.match(outcome(f, payload(p)), /committed/u);
  run(f.lane, "read-tree", "HEAD~1");
  run(f.lane, "add", ".claude/hooks/_gen.mjs");
  write(f.lane, ".claude/hooks/new.mjs", "export const c = 1;\n");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "index_revert_staged" && e.recovery.includes("git reset -q -- '.claude/hooks/hand.mjs'") && !e.recovery.includes("_gen.mjs"));
});

test("a staged revert quotes a hook path that holds a space and a single quote", () => {
  const f = fixture();
  editHooks(f);
  write(f.lane, ".claude/hooks/a b'c.mjs", "export const d = 1;\n");
  const p = propose(f.root, "issue-1");
  assert.match(outcome(f, payload(p)), /committed/u);
  run(f.lane, "read-tree", "HEAD~1");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "index_revert_staged" && e.recovery.includes("'.claude/hooks/a b'\\''c.mjs'"));
});

test("a lane is refused when origin/HEAD cannot be read", () => {
  const f = fixture();
  editHooks(f);
  run(f.root, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  const before = run(f.lane, "rev-parse", "HEAD");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "branch_refused" && /git remote set-head origin --auto/u.test(e.recovery));
  assert.equal(run(f.lane, "rev-parse", "HEAD"), before);
});

test("a lane on a non-main default branch is refused through origin/HEAD", () => {
  const f = fixture();
  editHooks(f);
  run(f.lane, "checkout", "-q", "-b", "develop");
  run(f.root, "update-ref", "refs/remotes/origin/develop", run(f.root, "rev-parse", "HEAD"));
  run(f.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "branch_refused" && /default branch develop/u.test(e.message));
});

// R8
test("No, any other answer and an unknown payload shape commit nothing and leave the state byte-identical", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const before = snapshot(f);
  assert.match(outcome(f, payload(p, "No")), /declined.*Do not ask again/u);
  assert.match(outcome(f, payload(p, "Yes, please")), /nothing committed.*not exactly "Yes".*operator: review the --lane output, then run --commit <digest> in a terminal/u);
  const odd = { ...payload(p), tool_response: { answers: ["Yes"] } };
  assert.match(outcome(f, odd), /unknown shape/u);
  assert.equal(outcome(f, { tool_input: { questions: [] } }), null);
  assert.deepEqual(snapshot(f), before);
});

// R10, R12: the hook scripts
test("the answers guard denies a pre-filled answers map next to a hook commit question", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  const q = p.ask.questions[0];
  const call = (tool_input) => spawnSync("node", [ANSWERS_GUARD], { input: JSON.stringify({ tool_name: "AskUserQuestion", tool_input }), encoding: "utf8" });
  const denied = call({ questions: [q], answers: { [q.question]: "Yes" } });
  const out = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, /MERGE-ASK-APPROVAL.*answered in the dialog/u);
  assert.equal(call({ questions: [q] }).stdout.includes("deny"), false);
  assert.equal(call({ questions: [q], answers: {} }).stdout.includes("deny"), false);
});

test("the PostToolUse hook commits on a Yes, never blocks and pushes nothing", () => {
  const f = fixture();
  editHooks(f);
  write(f.root, "scripts/security/scan-staged-diff.mjs", "process.exit(0);\n");
  const p = propose(f.root, "issue-1");
  const hook = (input) => spawnSync("node", [POST_HOOK], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: f.root } });
  const no = hook(payload(p, "No"));
  assert.equal(no.status, 0);
  assert.match(JSON.parse(no.stdout).hookSpecificOutput.additionalContext, /declined/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
  const yes = hook(payload(p));
  assert.equal(yes.status, 0);
  assert.match(JSON.parse(yes.stdout).hookSpecificOutput.additionalContext, /^HOOK-COMMIT-ASK-APPROVAL: committed [0-9a-f]{40} on issue-1/u);
  assert.equal(run(f.lane, "log", "-1", "--format=%s"), HOOK_COMMIT_SUBJECT);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "hook-commit-outside-"));
  const notGit = spawnSync("node", [POST_HOOK], { input: JSON.stringify(payload(p)), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: outside } });
  assert.equal(notGit.status, 0);
  assert.match(String(notGit.stdout), /nothing committed/u);
});

test("the vendored hook copy matches its core source apart from the banner", () => {
  const core = fs.readFileSync(path.join(repoRoot, "packages/core/src/github/ask-hook-commit.mjs"), "utf8");
  assert.ok(fs.readFileSync(HOOK_MIRROR, "utf8").endsWith(core));
});

// R1, R2: the CLI
test("the proposal CLI prints the documented shape and refuses with a code and a recovery", async () => {
  const f = fixture();
  const capture = () => { const chunks = []; return { chunks, stream: { write: (c) => chunks.push(c) } }; };
  const run1 = async (argv) => { const out = capture(); const err = capture(); process.exitCode = 0; await proposalCli(argv, { stdout: out.stream, stderr: err.stream, cwd: f.lane }); const code = process.exitCode; process.exitCode = 0; return { code, out: out.chunks.join(""), err: err.chunks.join("") }; };
  const none = await run1(["--lane", "issue-1"]);
  assert.equal(none.code, 1);
  assert.deepEqual(Object.keys(JSON.parse(none.out)), ["ok", "code", "message", "recovery"]);
  assert.equal(JSON.parse(none.out).code, "no_hook_changes");
  assert.match(JSON.parse(none.out).recovery, /Resume the lane/);
  assert.ok(!JSON.parse(none.out).recovery.includes(SCRIPT_ROUTE));
  const bogus = JSON.parse((await run1(["--lane", "bogus"])).out);
  assert.equal(bogus.code, "lane_not_found");
  assert.ok(bogus.recovery.endsWith(SCRIPT_ROUTE));
  assert.ok(JSON.parse((await run1([])).out).recovery.endsWith(SCRIPT_ROUTE));
  const noLane = await run1([]);
  assert.equal(noLane.code, 1);
  assert.deepEqual(Object.keys(JSON.parse(noLane.out)), ["ok", "code", "message", "recovery"]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "hook-commit-nogit-"));
  const out = capture();
  process.exitCode = 0;
  await proposalCli(["--lane", "issue-1"], { stdout: out.stream, stderr: capture().stream, cwd: outside });
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  assert.deepEqual(Object.keys(JSON.parse(out.chunks.join(""))), ["ok", "code", "message", "recovery"]);
  assert.match((await run1(["--help"])).out, /--lane <kind>-<n>/u);
  const unborn = fs.mkdtempSync(path.join(os.tmpdir(), "hook-commit-unborn-"));
  run(unborn, "init", "-q", "-b", "feature");
  run(unborn, "remote", "add", "origin", "https://github.com/example/fixture.git");
  run(unborn, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  fs.mkdirSync(path.join(unborn, "tmp/worktrees/dev-loops"), { recursive: true });
  fs.symlinkSync(unborn, path.join(unborn, "tmp/worktrees/dev-loops/issue-1"));
  const out2 = capture();
  process.exitCode = 0;
  await proposalCli(["--lane", "issue-1"], { stdout: out2.stream, stderr: capture().stream, cwd: unborn });
  const refusal = JSON.parse(out2.chunks.join(""));
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  assert.equal(refusal.code, "proposal_failed");
  assert.ok(typeof refusal.code === "string" && refusal.recovery.length > 0, "a plain git failure still prints a refusal with a recovery");
  editHooks(f);
  const ok = await run1(["--lane", "issue-1"]);
  assert.equal(ok.code, 0);
  assert.deepEqual(Object.keys(JSON.parse(ok.out)), ["ok", "repo", "lane", "branch", "parentSha", "paths", "digest", "diff", "diffFile", "ask"]);
  assert.match((await run1(["--help"])).out, /\[--commit <digest>\]/u);
  const first = JSON.parse(ok.out);
  assert.deepEqual(fs.readFileSync(first.diffFile), Buffer.from(first.diff));
  const again = JSON.parse((await run1(["--lane", "issue-1"])).out);
  assert.deepEqual(again.ask, first.ask, "a rebuild at the same head prints the same ask");
  assert.equal(again.diffFile, first.diffFile);
  assert.deepEqual(fs.readFileSync(again.diffFile), fs.readFileSync(first.diffFile));
});

test("the diff file holds the raw bytes that the digest covers", () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.lane, ".claude/hooks/hand.mjs"), Buffer.from([0x61, 0xe2, 0x82, 0xac, 0x0a]));
  const p = propose(f.root, "issue-1");
  assert.equal(p.ok, true);
  assert.equal(`sha256:${createHash("sha256").update(fs.readFileSync(p.diffFile)).digest("hex")}`, p.digest);
});

// A lone C1 byte: decoding turns it into U+FFFD, so only a raw-byte UTF-8 check sees it.
const writeNonUtf8Hook = (f) => fs.writeFileSync(path.join(f.lane, ".claude/hooks/hand.mjs"), Buffer.from([0x61, 0x9b, 0x0a]));

test("the script refuses a non-UTF-8 hook diff on --lane and --commit, writes no diff file and commits nothing", async () => {
  const f = fixture();
  writeNonUtf8Hook(f);
  const parent = run(f.lane, "rev-parse", "HEAD");
  const cli = cliRunner(f);
  for (const argv of [["--lane", "issue-1"], ["--lane", "issue-1", "--commit", `sha256:${"0".repeat(64)}`]]) {
    const { code, json } = await cli(argv);
    assert.equal(code, 1);
    assert.equal(json.code, "control_characters");
    assert.match(json.message, /not valid UTF-8/u);
    assert.ok(json.recovery.includes("UTF-8") && json.recovery.includes(SCRIPT_ROUTE));
  }
  assert.equal(fs.existsSync(path.join(f.root, "tmp/hook-commit-proposals")), false);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), parent);
});

test("the answer-time commit refuses a non-UTF-8 hook diff with control_characters and commits nothing", () => {
  const f = fixture();
  writeNonUtf8Hook(f);
  const parentSha = run(f.lane, "rev-parse", "HEAD");
  const facts = { repo: "example/fixture", lane: "issue-1", branch: "issue-1", parentSha, digest: `sha256:${"0".repeat(64)}` };
  assert.throws(() => commitApprovedHookDiff({ facts, yesDescription: "", mainCheckout: f.root, scanScript: f.cleanScan }), (e) => e.code === "control_characters");
  assert.equal(run(f.lane, "rev-parse", "HEAD"), parentSha);
});

test("a Yes with a missing or changed diff file commits nothing and names the stale recovery", () => {
  const f = fixture();
  editHooks(f);
  const p = propose(f.root, "issue-1");
  fs.rmSync(p.diffFile);
  assert.ok(outcome(f, payload(p)).includes(`(stale_proposal)`) && outcome(f, payload(p)).includes(HOOK_COMMIT_STALE_RECOVERY));
  fs.writeFileSync(p.diffFile, "other bytes\n");
  assert.match(outcome(f, payload(p)), /\(stale_proposal\)/u);
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
  writeProposalDiffFile(p);
  assert.match(outcome(f, payload(p)), /committed/u);
});

test("writeProposalDiffFile replaces a symlink at the diff file path", () => {
  const f = fixture();
  editHooks(f);
  const p = computeProposal(f.root, "issue-1");
  const target = path.join(f.root, "victim.txt");
  fs.writeFileSync(target, "keep\n");
  fs.mkdirSync(path.dirname(p.diffFile), { recursive: true });
  fs.symlinkSync(target, p.diffFile);
  writeProposalDiffFile(p);
  assert.equal(fs.lstatSync(p.diffFile).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(target, "utf8"), "keep\n");
  assert.deepEqual(fs.readFileSync(p.diffFile), Buffer.from(p.diffBytes));
});

test("a Yes with an unreadable diff file refuses with its own code, not stale_proposal", () => {
  const f = fixture();
  editHooks(f);
  const p = computeProposal(f.root, "issue-1");
  fs.mkdirSync(p.diffFile, { recursive: true }); // a directory at the path reads as EISDIR
  const text = outcome(f, payload(p));
  assert.match(text, /\(diff_file_unreadable\).*EISDIR/u);
  assert.ok(text.includes(`remove whatever sits at ${p.diffFile}`));
  assert.equal(run(f.lane, "rev-parse", "HEAD"), p.parentSha);
});

test("--commit commits without a diff file", () => {
  const f = fixture();
  editHooks(f);
  const p = computeProposal(f.root, "issue-1");
  assert.equal(fs.existsSync(p.diffFile), false);
  const sha = commitApprovedHookDiff({ facts: p, yesDescription: p.yesDescription, mainCheckout: f.root, scanScript: f.cleanScan }).sha;
  assert.equal(run(f.lane, "rev-parse", "HEAD"), sha);
});

// R19: the no-dialog operator route
const cliRunner = (f) => async (argv) => {
  const chunks = [];
  process.exitCode = 0;
  await proposalCli(argv, { stdout: { write: (c) => chunks.push(c) }, stderr: { write: () => {} }, cwd: f.lane });
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, json: JSON.parse(chunks.join("")) };
};

test("--commit with the reviewed digest commits exactly that proposal and prints the sha", async () => {
  const f = fixture();
  editHooks(f);
  write(f.lane, "src/app.mjs", "export const app = 2;\n");
  run(f.lane, "add", "src/app.mjs");
  write(f.root, "scripts/security/scan-staged-diff.mjs", "process.exit(0);\n");
  const cli = cliRunner(f);
  const proposal = (await cli(["--lane", "issue-1"])).json;
  fs.rmSync(proposal.diffFile);
  const done = await cli(["--lane", "issue-1", "--commit", proposal.digest]);
  assert.equal(done.code, 0);
  assert.deepEqual(Object.keys(done.json), ["ok", "sha", "branch", "paths"]);
  assert.equal(done.json.sha, run(f.lane, "rev-parse", "HEAD"));
  assert.equal(run(f.lane, "rev-parse", "HEAD~1"), proposal.parentSha);
  assert.deepEqual(run(f.lane, "diff", "--name-only", "HEAD~1", "HEAD").split("\n"), proposal.paths);
  assert.equal(run(f.lane, "diff", "--cached", "--name-only"), "src/app.mjs");
  const again = await cli(["--lane", "issue-1", "--commit", proposal.digest]);
  assert.equal(again.code, 1);
  assert.equal(again.json.code, "no_hook_changes", "a repeat finds no remaining diff");
});

test("--commit with a digest that differs from the recomputed proposal commits nothing and names the stale recovery", async () => {
  const f = fixture();
  editHooks(f);
  write(f.root, "scripts/security/scan-staged-diff.mjs", "process.exit(0);\n");
  const cli = cliRunner(f);
  const reviewed = (await cli(["--lane", "issue-1"])).json.digest;
  write(f.lane, ".claude/hooks/hand.mjs", "export const a = 3;\n");
  const before = snapshot(f);
  const stale = await cli(["--lane", "issue-1", "--commit", reviewed]);
  assert.equal(stale.code, 1);
  assert.equal(stale.json.code, "stale_proposal");
  assert.ok(stale.json.recovery.includes("Run `dev-loops-run") && stale.json.recovery.endsWith(SCRIPT_ROUTE));
  assert.deepEqual(snapshot(f), before);
  assert.equal((await cli(["--lane", "issue-1", "--commit", "abc"])).json.code, "invalid_arguments");
});

test("--commit refuses with the operator git commit recovery when the scanner is missing", async () => {
  const f = fixture();
  editHooks(f);
  const cli = cliRunner(f);
  const { digest } = (await cli(["--lane", "issue-1"])).json;
  const refused = await cli(["--lane", "issue-1", "--commit", digest]);
  assert.equal(refused.json.code, "scanner_missing");
  assert.match(refused.json.recovery, /^operator: review the --lane diff.*plain `git commit`/u);
  assert.ok(refused.json.recovery.includes(HOOK_COMMIT_SUBJECT));
  assert.ok(!refused.json.recovery.includes("--commit <digest>"));
});

test("--commit with an index that cannot sync after the commit names the git reset step and no --commit route", async () => {
  const f = fixture();
  editHooks(f);
  write(f.root, "scripts/security/scan-staged-diff.mjs", "process.exit(0);\n");
  const cli = cliRunner(f);
  const { digest, parentSha } = (await cli(["--lane", "issue-1"])).json;
  fs.writeFileSync(path.join(run(f.lane, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  const refused = await cli(["--lane", "issue-1", "--commit", digest]);
  assert.equal(refused.code, 1);
  assert.equal(refused.json.code, "index_sync_failed");
  assert.match(refused.json.recovery, /git reset -q -- \.claude\/hooks/u);
  assert.ok(!refused.json.recovery.includes("--commit <digest>"));
  assert.equal(run(f.lane, "rev-parse", "HEAD~1"), parentSha);
});

// The merge wrapper is the second proposed path, next to the hook directory.
const WRAPPER = "scripts/github/merge-pr.mjs";
const wrapperFixture = () => fixture({ [WRAPPER]: "export const m = 1;\n", "scripts/github/other.mjs": "export const o = 1;\n" });
const editWrapper = (f) => write(f.lane, WRAPPER, "export const m = 2;\n");

const commitsOnYes = (f, expected, under) => {
  const p = propose(f.root, "issue-1");
  assert.deepEqual(p.paths, expected);
  assert.equal(p.ask.questions[0].question, buildHookCommitQuestion(p));
  const lines = p.ask.questions[0].options[0].description.split("\n");
  for (const x of expected) assert.ok(lines.includes(`- ${x}`), x);
  const message = outcome(f, payload(p));
  assert.match(message, /^HOOK-COMMIT-ASK-APPROVAL: committed [0-9a-f]{40} on issue-1 /u);
  if (under) assert.ok(message.includes(` under ${under}). Nothing was pushed.`), message);
  assert.equal(run(f.lane, "rev-parse", "HEAD~1"), p.parentSha);
  assert.equal(run(f.lane, "log", "-1", "--format=%s"), HOOK_COMMIT_SUBJECT);
  assert.deepEqual(run(f.lane, "diff", "--name-only", "HEAD~1", "HEAD").split("\n"), expected);
  assert.equal(run(f.lane, "status", "--porcelain=v1", "--", ...expected), "");
};

test("a merge wrapper edit alone is proposed and committed on a Yes", () => {
  const f = wrapperFixture();
  editWrapper(f);
  commitsOnYes(f, [WRAPPER], WRAPPER);
});

// A git stub that localizes the unmatched-pathspec error unless the caller forces LC_ALL=C.
test("a non-English locale still proposes a hook edit in a repo without the merge wrapper", () => {
  const f = fixture();
  editHooks(f);
  const bin = path.join(f.root, "tmp", "bin");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  write(bin, "git", `#!/bin/sh\nif [ "$LC_ALL" != C ] && [ "$*" = "add -A -- ${WRAPPER}" ]; then echo "fatal: Pfadspezifikation passt zu keiner Datei" >&2; exit 128; fi\nexec '${realGit}' "$@"\n`);
  fs.chmodSync(path.join(bin, "git"), 0o755);
  const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.LC_ALL = "de_DE.UTF-8";
  try {
    assert.deepEqual(computeProposal(f.root, "issue-1").paths, [".claude/hooks/_gen.mjs", ".claude/hooks/hand.mjs"]);
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("a hook edit and a merge wrapper edit make one proposal and one commit", () => {
  const f = wrapperFixture();
  editWrapper(f);
  write(f.lane, ".claude/hooks/hand.mjs", "export const a = 2;\n");
  commitsOnYes(f, [".claude/hooks/hand.mjs", WRAPPER], `.claude/hooks/ and ${WRAPPER}`);
});

test("edits next to the merge wrapper stay out of the proposal and the commit", () => {
  const f = wrapperFixture();
  write(f.lane, "scripts/github/other.mjs", "export const o = 2;\n");
  write(f.lane, "src/app.mjs", "export const app = 2;\n");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "no_hook_changes" && e.message.includes(WRAPPER));
  editWrapper(f);
  commitsOnYes(f, [WRAPPER]);
});

test("a deleted merge wrapper is proposed and committed as a deletion", () => {
  const f = wrapperFixture();
  fs.rmSync(path.join(f.lane, WRAPPER));
  assert.match(computeProposal(f.root, "issue-1").diff, /^deleted file mode/mu);
  commitsOnYes(f, [WRAPPER]);
  assert.equal(run(f.lane, "ls-tree", "--name-only", "HEAD", "--", WRAPPER), "");
});

test("a crash between the ref update and the index reset names the merge wrapper in the recovery", () => {
  const f = wrapperFixture();
  editWrapper(f);
  assert.match(outcome(f, payload(propose(f.root, "issue-1"))), /committed/u);
  run(f.lane, "read-tree", "HEAD~1");
  assert.throws(() => computeProposal(f.root, "issue-1"), (e) => e.code === "index_revert_staged" && e.recovery.includes(`git reset -q -- '${WRAPPER}'`));
});

test("an index that cannot sync after a merge wrapper commit names the wrapper in the reset recovery", () => {
  const f = wrapperFixture();
  editWrapper(f);
  const p = propose(f.root, "issue-1");
  fs.writeFileSync(path.join(run(f.lane, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  assert.throws(() => commitApprovedHookDiff({ facts: p, yesDescription: p.yesDescription, mainCheckout: f.root, scanScript: f.cleanScan }), (e) => e.code === "index_sync_failed" && /git reset -q -- /u.test(e.recovery) && e.recovery.includes(WRAPPER));
});

test("the CLI help names the merge wrapper and --commit commits a wrapper-only lane", async () => {
  const f = wrapperFixture();
  editWrapper(f);
  write(f.root, "scripts/security/scan-staged-diff.mjs", "process.exit(0);\n");
  const help = [];
  await proposalCli(["--help"], { stdout: { write: (c) => help.push(c) } });
  assert.ok(help.join("").includes(WRAPPER));
  const cli = cliRunner(f);
  const { digest } = (await cli(["--lane", "issue-1"])).json;
  const done = await cli(["--lane", "issue-1", "--commit", digest]);
  assert.deepEqual(done.json.paths, [WRAPPER]);
});
