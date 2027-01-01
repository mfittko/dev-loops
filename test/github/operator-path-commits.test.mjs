// Merge precondition `operator_path_commit` and its ask hook (HOOK-DIFF-ASK-APPROVAL). Disposable fixture repositories only.
import { test, afterAll } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildApprovalQuestion, buildGrantQuestion, buildHookDiffQuestion, classifyAskOutcome, extractYesAnswer, parseHookDiffQuestion, readHookDiffGrant, writeApprovalRecord,
} from "@dev-loops/core/github/ask-merge-approval";
import { OPERATOR_PATH_CONTROL_RECOVERY, OPERATOR_PATH_EVALUATION_RECOVERY, resolveOperatorPathRefusal, writeProposalDiffFile } from "../../scripts/github/_operator-path-commits.mts";

const extractYesHookDiff = (payload) => extractYesAnswer(payload, "hookDiff");
const classifyHookDiffOutcome = (payload) => classifyAskOutcome(payload, "hookDiff");
const HOOK = ".claude/hooks/a.mjs";
const WRAPPER = "scripts/github/merge-pr.mjs";
const REPO = "example/fixture";
const repoRoot = path.resolve(import.meta.dirname, "../..");
const dirs = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
const gitIn = (cwd) => (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "operator-paths-"));
  dirs.push(dir);
  return dir;
};

// A repository whose `origin/main` holds both protected paths, checked out on branch `pr`.
function makeRepo() {
  const root = tempDir();
  const git = gitIn(root);
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const commit = (subject) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("config", "core.ignorecase", "false");
  write(HOOK, "one\ntwo\nthree\nfour\nfive\n");
  write(WRAPPER, "base\n");
  write("src/x.mjs", "base\n");
  write(".gitignore", "tmp/\n");
  commit("chore: base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "pr");
  // An approval directory of its own: `keyless` until a record is written into it.
  // A hook ignores the directory override, so the preload moves its account home to the same directory.
  const home = tempDir();
  const testEnv = { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(home, ".config/dev-loops/merge-approvals"), DEVLOOPS_TEST_HOME: home };
  const check = (opts = {}) => resolveOperatorPathRefusal({ base: "origin/main", head: git("rev-parse", "HEAD"), repoRoot: root, repo: REPO, pr: 7, env: testEnv, ...opts });
  return { root, git, write, commit, check, env: testEnv };
}

// The main branch moves on, and `origin/main` follows.
function commitOnMain(repo, files) {
  repo.git("checkout", "-q", "main");
  for (const [file, text] of Object.entries(files)) repo.write(file, text);
  repo.commit("chore: main change");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "pr");
}
const mergeMain = (repo) => repo.git("merge", "-q", "--no-ff", "-m", "merge main", "main");

// Two ordinary lane commits on the two protected paths.
function makeLane() {
  const repo = makeRepo();
  repo.write(HOOK, "lane\ntwo\nthree\nfour\nfive\n");
  repo.commit("fix(x): hook");
  repo.write(WRAPPER, "lane\n");
  repo.commit("fix(x): wrapper");
  return repo;
}

const questionIn = (refusal) => /`(Approve hook diff of [^`]+)`/u.exec(refusal.recovery)?.[1];
const factsOf = (refusal) => parseHookDiffQuestion(questionIn(refusal));
const diffFileOf = (repo, refusal) => path.join(realpathSync(repo.root), `tmp/hook-diffs/${factsOf(refusal).digest}.diff`);
const options = [{ label: "Yes", description: "Approve this hook diff" }, { label: "No", description: "Do not approve" }];
const payload = (question, answer = "Yes", extra = {}) => ({ session_id: "s", tool_input: { questions: [{ question, options, multiSelect: false, ...extra }] }, tool_response: { answers: { [question]: answer } } });

function runHook(name, input, repo) {
  return spawnSync("node", ["--import", path.join(repoRoot, "test/github/ask-approval-userinfo-preload.mjs"), path.join(repoRoot, ".claude/hooks", name)], {
    input: JSON.stringify(input), cwd: repo.root, encoding: "utf8", timeout: 30_000,
    env: { ...env, ...repo.env, CLAUDE_PROJECT_DIR: repo.root },
  });
}
const contextOf = (result) => JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
const answer = (repo, question, reply, extra) => contextOf(runHook("post-tool-use-ask-approval.mjs", payload(question, reply, extra), repo));

test("two ordinary lane commits: refuse, the operator answers Yes to the hook, pass", () => {
  const repo = makeLane();
  const refusal = repo.check();
  for (const file of [HOOK, WRAPPER]) assert.ok(refusal.reason.includes(JSON.stringify(file)), refusal.reason);
  const diffFile = diffFileOf(repo, refusal);
  assert.ok(refusal.reason.includes(diffFile));
  assert.equal(createHash("sha256").update(readFileSync(diffFile)).digest("hex"), factsOf(refusal).digest);
  assert.match(refusal.recovery, /`Yes` \(description `Approve this hook diff`\) and `No` \(description `Do not approve`\)/);
  assert.match(refusal.recovery, /after a Yes, run the merge wrapper again/);
  assert.match(refusal.recovery, /HOOK-DIFF-ASK-APPROVAL/);
  assert.match(refusal.recovery, /Claude Code session/);
  assert.match(answer(repo, questionIn(refusal), "Yes"), /^HOOK-DIFF-ASK-APPROVAL: recorded/);
  assert.equal(repo.check(), null);
  // A record makes the host keyed; the same head still passes and nothing else does.
  assert.equal(repo.check(), null);
  assert.equal(repo.check({ pr: 8 }) === null, false);
  assert.equal(repo.check({ repo: "example/other" }) === null, false);
});

// Writes a record for the refusal's question, as the ask hook does.
function approve(repo, refusal = repo.check()) {
  const facts = factsOf(refusal);
  writeApprovalRecord({ approval: { ...facts, question: questionIn(refusal), answer: "Yes" } }, repo.env);
  assert.equal(repo.check(), null);
  return facts;
}

test("a later change of a protected path refuses with a new digest", () => {
  const repo = makeLane();
  const first = approve(repo);
  repo.write(HOOK, "later\n");
  repo.commit("fix(x): more");
  const refusal = repo.check();
  assert.notEqual(factsOf(refusal).digest, first.digest);
  approve(repo, refusal);
});

test("a commit on other paths and a base merge that leaves the PR's protected files keep the approval", () => {
  const repo = makeRepo();
  repo.write(HOOK, "lane\ntwo\nthree\nfour\nfive\n");
  repo.commit("fix(x): hook");
  approve(repo);
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): other");
  assert.equal(repo.check(), null);
  commitOnMain(repo, { "src/y.mjs": "main\n", [WRAPPER]: "main wrapper\n" });
  mergeMain(repo);
  assert.equal(repo.check(), null);
});

test("a base merge that changed a protected file of the PR, in another line, needs a new answer", () => {
  const repo = makeRepo();
  repo.write(HOOK, "lane\ntwo\nthree\nfour\nfive\n");
  repo.commit("fix(x): hook");
  const first = approve(repo);
  commitOnMain(repo, { [HOOK]: "one\ntwo\nthree\nfour\nmain\n" });
  mergeMain(repo);
  assert.notEqual(factsOf(repo.check()).digest, first.digest);
});

for (const [name, change] of Object.entries({
  "a hook edit": (repo) => repo.write(HOOK, "lane\n"),
  "a deletion": (repo) => repo.git("rm", "-q", HOOK),
  "a mode-only change": (repo) => chmodSync(path.join(repo.root, HOOK), 0o755),
  "a rename out of .claude/hooks/": (repo) => repo.git("mv", HOOK, "src/a.mjs"),
  // Added through the index, so a case-insensitive file system does not fold the path into .claude/hooks.
  "a case-variant path": (repo) => {
    repo.git("update-index", "--add", "--cacheinfo", `100644,${repo.git("rev-parse", "HEAD:src/x.mjs")},.Claude/Hooks/a.mjs`);
    repo.git("commit", "-q", "-m", "fix(x): y");
  },
})) {
  test(`refuses ${name}`, () => {
    const repo = makeRepo();
    change(repo);
    if (name !== "a case-variant path") repo.commit("fix(x): y");
    assert.ok(factsOf(repo.check()));
  });
}

// Stages raw name bytes through the index: argv cannot carry invalid UTF-8, and a file system can fold or reject the name.
function commitName(repo, name) {
  const entry = `100644 ${repo.git("rev-parse", "HEAD:src/x.mjs")}\t`;
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: repo.root, env, input: Buffer.concat([Buffer.from(entry), Buffer.from(name), Buffer.from("\0")]), timeout: 30_000 });
  repo.git("commit", "-q", "-m", "fix(x): y");
}

// U+212A (Kelvin sign) and U+017F (long s) are the simple case folding variants of k and s outside ASCII.
for (const [name, file] of Object.entries({
  ".claude/hooks": ".claude/hoo\u212A\u017F/a.mjs",
  "scripts/github/merge-pr.mjs": "\u017Fcripts/github/merge-pr.mj\u017F",
})) {
  test(`a Unicode case variant of ${name} asks for the hook diff approval`, () => {
    const repo = makeRepo();
    commitName(repo, file);
    const refusal = repo.check();
    assert.ok(refusal.reason.includes(JSON.stringify(file)), refusal.reason);
    assert.ok(factsOf(refusal));
  });
}

test("the diff file holds a protected file with a decomposed Unicode name next to another protected file", () => {
  const repo = makeRepo();
  repo.write(HOOK, "hook-content\n");
  repo.write("src/x.mjs", "decomposed-content\n");
  repo.commit("fix(x): hook");
  commitName(repo, ".claude/hooks/e\u0301.mjs");
  const diff = readFileSync(diffFileOf(repo, repo.check()), "utf8");
  assert.match(diff, /^\+hook-content$/mu);
  assert.match(diff, /^\+decomposed-content$/mu);
});

test.each(["_merge-post-steps", "_merge-evidence-run", "_merge-copilot-disposition"])("the module %s of the merge command asks for the same hook diff approval as the merge command", (name) => {
  const repo = makeRepo();
  repo.write(`scripts/github/${name}.mts`, "step\n");
  repo.commit("fix(x): y");
  const refusal = repo.check();
  assert.ok(refusal.reason.includes(`"scripts/github/${name}.mts"`), refusal.reason);
  assert.ok(factsOf(refusal));
});

test("a path that only resembles a protected path stays unprotected", () => {
  const repo = makeRepo();
  for (const file of [".claude/hoo\u212A\u017F-old/a.mjs", "scripts/github/merge-pr.mj\u017Fx", ".claude/ho\u00F6ks/a.mjs"]) commitName(repo, file);
  assert.equal(repo.check(), null);
});

test("a name that is not valid UTF-8 matches with ASCII case folding", () => {
  const invalid = (prefix) => Buffer.concat([Buffer.from(prefix), Buffer.from([0x9b])]);
  const outside = makeRepo();
  commitName(outside, invalid(".claude/hoo\u212A\u017F/a"));
  assert.equal(outside.check(), null);
  const inside = makeRepo();
  commitName(inside, invalid(".Claude/Hooks/a"));
  assert.equal(inside.check().recovery, OPERATOR_PATH_CONTROL_RECOVERY);
});

test("a head .gitattributes cannot hide the content as a binary blob", () => {
  const repo = makeRepo();
  repo.write(".gitattributes", ".claude/hooks/** -diff\n");
  repo.write(HOOK, "visible-line\n");
  repo.commit("fix(x): y");
  assert.match(readFileSync(diffFileOf(repo, repo.check()), "utf8"), /^\+visible-line$/mu);
});

test("a PR with no protected path passes without a record and writes no file", () => {
  const repo = makeRepo();
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  assert.equal(repo.check(), null);
  assert.equal(existsSync(path.join(repo.root, "tmp")), false);
});

test("a change of the merge wrapper under its .mts name asks for the hook diff approval", () => {
  const repo = makeRepo();
  const file = "scripts/github/merge-pr.mts";
  repo.write(file, "lane\n");
  repo.commit("fix(x): wrapper");
  const refusal = repo.check();
  assert.ok(refusal.reason.includes(JSON.stringify(file)), refusal.reason);
  assert.ok(factsOf(refusal));
});

// The repository Dockerfile pins git 2.39.5, which has no --attr-source.
test("a git without --attr-source passes a PR with no protected path and asks for one with", () => {
  const bin = tempDir();
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8", timeout: 30_000 }).trim();
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor a; do case "$a" in --attr-source*) echo "unknown option: $a" >&2; exit 129;; esac; done\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const plain = makeRepo();
  plain.write("src/x.mjs", "lane\n");
  plain.commit("fix(x): lane");
  const lane = makeLane();
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  try {
    assert.equal(plain.check(), null);
    assert.ok(factsOf(lane.check()));
  } finally {
    process.env.PATH = previous;
  }
});

test("a lane worktree writes the diff file into the main checkout", () => {
  const repo = makeLane();
  const lane = path.join(tempDir(), "lane");
  repo.git("worktree", "add", "-q", "--detach", lane, "HEAD");
  const refusal = repo.check({ repoRoot: lane });
  assert.ok(existsSync(diffFileOf(repo, refusal)));
});

test("the diff file replaces a symlink instead of writing through it", () => {
  const dir = tempDir();
  const target = path.join(dir, "target");
  writeFileSync(target, "keep");
  const diffFile = path.join(dir, "a.diff");
  symlinkSync(target, diffFile);
  writeProposalDiffFile({ diffFile, diffBytes: Buffer.from("new") });
  assert.equal(lstatSync(diffFile).isSymbolicLink(), false);
  assert.equal(readFileSync(target, "utf8"), "keep");
});

for (const [name, write] of Object.entries({
  "bytes that are not UTF-8": (repo) => repo.write(HOOK, Buffer.from([0x61, 0x9b, 0x0a])),
  "a terminal escape": (repo) => repo.write(HOOK, "a\u001b[2K\n"),
  "an invisible format character": (repo) => repo.write(HOOK, "a\u200bb\n"),
  "a variation selector": (repo) => repo.write(HOOK, "a\ufe0f\n"),
  "a format character in a path": (repo) => repo.write(".claude/hooks/a\u202e.mjs", "x\n"),
  "a tab in a path": (repo) => repo.write(".claude/hooks/a\tb.mjs", "x\n"),
})) {
  test(`refuses ${name} before any question`, () => {
    const repo = makeRepo();
    write(repo);
    repo.commit("fix(x): y");
    const refusal = repo.check();
    assert.equal(refusal.recovery, OPERATOR_PATH_CONTROL_RECOVERY);
    assert.doesNotMatch(refusal.reason, /[\u001b\u200b\u202e]/u);
    assert.equal(existsSync(path.join(repo.root, "tmp")), false);
  });
}

test("a character that only the base version holds refuses and names the merge by hand", () => {
  const repo = makeRepo();
  commitOnMain(repo, { [HOOK]: "one\r\ntwo\r\n" });
  repo.git("merge", "-q", "--ff-only", "main");
  repo.write(HOOK, "one\ntwo\n");
  repo.commit("fix(x): lf");
  const refusal = repo.check();
  assert.equal(refusal.recovery, OPERATOR_PATH_CONTROL_RECOVERY);
  assert.match(refusal.recovery, /only the base version does.*the operator reviews the PR and merges it by hand/);
});

test("a shallow clone with origin/main at the boundary passes without a protected path and keeps the digest of the full clone", () => {
  const repo = makeRepo();
  commitOnMain(repo, { "src/y.mjs": "main\n" });
  repo.git("merge", "-q", "--ff-only", "main");
  const shallowCheck = () => {
    const clone = path.join(tempDir(), "clone");
    repo.git("clone", "-q", "--depth", "2", "--branch", "pr", `file://${repo.root}`, clone);
    gitIn(clone)("update-ref", "refs/remotes/origin/main", "HEAD~1");
    assert.equal(gitIn(clone)("rev-parse", "--is-shallow-repository"), "true");
    return repo.check({ repoRoot: clone, head: gitIn(clone)("rev-parse", "HEAD") });
  };
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  assert.equal(shallowCheck(), null);
  repo.git("reset", "-q", "--hard", "HEAD~1");
  repo.write(HOOK, "lane\n");
  repo.commit("fix(x): hook");
  assert.equal(factsOf(shallowCheck()).digest, factsOf(repo.check()).digest);
});

const operatorApproval = (body) => ({ approvedBy: "op", comments: [{ login: "op", type: "User", body }] });

test("without the hook key a fresh operator approval at the head or patch-id passes, and nothing less does", () => {
  const repo = makeLane();
  const head = repo.git("rev-parse", "HEAD");
  const patchId = "a".repeat(40);
  assert.match(repo.check().recovery, /without the hook key, a fresh operator approval/);
  assert.ok(repo.check().recovery.includes(`an APPROVED review by the operator on head ${head}, or an operator comment \`approve merge ${head}\``));
  assert.equal(repo.check({ approval: operatorApproval(`approve merge ${head}`) }), null);
  assert.equal(repo.check({ approval: { ...operatorApproval(`approve merge ${"b".repeat(40)} patch-id ${patchId}`), currentPatchId: patchId } }), null);
  assert.ok(repo.check({ approval: { approvedBy: "op" } }));
  assert.ok(repo.check({ approval: operatorApproval(`approve merge ${"b".repeat(40)}`) }));
});

test("with the hook key only the signed record passes", () => {
  const repo = makeLane();
  const head = repo.git("rev-parse", "HEAD");
  const refusal = repo.check();
  const otherKind = buildGrantQuestion({ gate: "draft_gate", round: 1, repo: REPO, pr: 7, headSha: head });
  writeApprovalRecord({ approval: { repo: REPO, pr: 7, headSha: head, question: otherKind, answer: "Yes" } }, repo.env);
  const keyed = repo.check({ approval: operatorApproval(`approve merge ${head}`) });
  assert.match(keyed.recovery, /Claude Code session/);
  assert.doesNotMatch(keyed.recovery, /without the hook key, a fresh/);
  approve(repo, refusal);
});

test("an unusable key refuses with the key recovery", () => {
  const repo = makeLane();
  approve(repo);
  chmodSync(path.join(repo.env.DEVLOOPS_APPROVAL_DIR, ".key"), 0o644);
  const refusal = repo.check({ approval: operatorApproval(`approve merge ${repo.git("rev-parse", "HEAD")}`) });
  assert.match(refusal.recovery, /the approval key or directory is unusable/);
  assert.ok(questionIn(refusal));
});

test("the reader rejects a record of another digest, PR, repository or question kind", () => {
  const repo = makeRepo();
  const facts = { repo: REPO, pr: 7, digest: "c".repeat(64) };
  const sign = (question, over = {}) => writeApprovalRecord({ approval: { repo: REPO, pr: 7, headSha: null, question, answer: "Yes", ...over } }, repo.env);
  sign(buildHookDiffQuestion({ ...facts, digest: "d".repeat(64) }));
  sign(buildHookDiffQuestion({ ...facts, pr: 8 }));
  sign(buildHookDiffQuestion({ ...facts, repo: "example/other" }));
  sign(buildApprovalQuestion({ repo: REPO, pr: 7, headSha: "e".repeat(40) }));
  assert.equal(readHookDiffGrant(facts, repo.env).granted, false);
  sign(buildHookDiffQuestion(facts));
  assert.equal(readHookDiffGrant(facts, repo.env).granted, true);
});

test("only the exact question, options and answer classify as a yes", () => {
  const question = buildHookDiffQuestion({ repo: REPO, pr: 7, digest: "c".repeat(64) });
  assert.equal(extractYesHookDiff(payload(question)).pr, 7);
  for (const text of [`${question} `, question.replace("#7", "#07"), question.replace(REPO, "example/.."), question.replace("c".repeat(64), "c".repeat(63))]) assert.equal(parseHookDiffQuestion(text), null, text);
  assert.equal(classifyHookDiffOutcome(payload(question, "No")), "declined");
  assert.equal(classifyHookDiffOutcome(payload(question, "Yes, please")), "other");
  assert.equal(classifyHookDiffOutcome(payload(question, "Yes", { multiSelect: true })), "other");
  assert.equal(classifyHookDiffOutcome(payload(`${question} `)), "near_miss");
  assert.equal(classifyHookDiffOutcome({ tool_input: { questions: [{ question }] } }), "unknown_shape");
});

test("the hook records nothing and names the recovery for every other outcome", () => {
  const repo = makeLane();
  const refusal = repo.check();
  const question = questionIn(refusal);
  const diffFile = diffFileOf(repo, refusal);
  assert.match(answer(repo, question, "No"), /declined[\s\S]*Do not ask again/);
  assert.match(answer(repo, question, "Maybe"), /not exactly "Yes"[\s\S]*--check/);
  assert.match(answer(repo, question, "No, fix the matcher first"), /If the operator declined, report the decline and do not ask again/);
  assert.match(answer(repo, question, "Yes", { options: [options[0], { label: "No", description: "Later" }] }), /not exactly "Yes"/);
  assert.match(answer(repo, `${question} `, "Yes"), /does not equal the hook diff template/);
  writeFileSync(diffFile, "changed");
  assert.match(answer(repo, question, "Yes"), /nothing recorded \(.*does not hash[\s\S]*--check/);
  unlinkSync(diffFile);
  assert.match(answer(repo, question, "Yes"), /nothing recorded \(ENOENT[\s\S]*--check/);
  mkdirSync(diffFile);
  assert.match(answer(repo, question, "Yes"), /nothing recorded \(EISDIR[\s\S]*--check/);
  assert.equal(existsSync(repo.env.DEVLOOPS_APPROVAL_DIR), false);
});

const throwing = (error) => () => { throw error; };
for (const [name, opts] of Object.entries({
  "the diff read throws": { readDiff: throwing(new Error("git exploded")) },
  "git times out": { readDiff: throwing(Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" })) },
  "the head SHA is unknown": { head: "0123456789012345678901234567890123456789" },
})) {
  test(`fails closed when ${name}`, () => {
    const refusal = makeRepo().check(opts);
    assert.match(refusal.reason, /could not be evaluated/);
    assert.equal(refusal.recovery, OPERATOR_PATH_EVALUATION_RECOVERY);
  });
}

test("an evaluation refusal carries no git advice", () => {
  const repo = makeRepo();
  repo.git("checkout", "-q", "--orphan", "orphan");
  repo.commit("chore: orphan");
  const refusal = repo.check();
  assert.match(refusal.reason, /could not be evaluated/);
  assert.doesNotMatch(refusal.reason, /hint:/);
});

for (const [name, forge] of Object.entries({
  "a replace ref": (repo, head) => repo.git("replace", head, "origin/main"),
  "a graft": (repo, head) => repo.write(".git/info/grafts", `${head}\n`),
  "an inherited GIT_DIR": () => { process.env.GIT_DIR = "/nowhere"; },
  "an inherited GIT_LITERAL_PATHSPECS": () => { process.env.GIT_LITERAL_PATHSPECS = "1"; },
})) {
  test(`${name} does not change the result`, () => {
    const repo = makeLane();
    const head = repo.git("rev-parse", "HEAD");
    const expected = factsOf(repo.check()).digest;
    const previous = { ...process.env };
    try {
      forge(repo, head);
      assert.equal(factsOf(repo.check({ head })).digest, expected);
    } finally {
      for (const key of ["GIT_DIR", "GIT_LITERAL_PATHSPECS"]) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
}

test("listed protected paths with an empty diff refuse", () => {
  const refusal = makeRepo().check({ readDiff: () => ({ paths: [HOOK], bytes: Buffer.alloc(0) }) });
  assert.match(refusal.reason, /could not be evaluated: .*empty/);
  assert.equal(refusal.recovery, OPERATOR_PATH_EVALUATION_RECOVERY);
});
