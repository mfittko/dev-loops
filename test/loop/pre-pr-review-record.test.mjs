import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { validatePrePrReview, writePrePrReviewRecord } from "../../scripts/loop/_pre-pr-review-record.mjs";
import { runCli } from "../../scripts/loop/record-pre-pr-review.mjs";
import { requiredSelfCheckIds } from "../../scripts/loop/_self-check-items.mjs";
import { main as createPr } from "../../scripts/github/create-pr.mjs";
import { compileClassifyRules } from "@dev-loops/core/analysis/diff-analyzer";
import { runGitFixture, runNode } from "../_helpers.mjs";

const git = (cwd, ...args) => runGitFixture(cwd, args);

function fixtureRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pre-pr-review-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  commit(dir, "src/a.mjs", "export const a = 1;\n");
  git(dir, "remote", "add", "origin", dir);
  return dir;
}

function commit(dir, file, content) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", `edit ${file}`);
}

const record = (dir) => writePrePrReviewRecord({ cwd: dir, verdict: "clean", disposition: "none" });

test("no record for the branch head is refused with pre_pr_review_missing naming the sanctioned command", async () => {
  const dir = fixtureRepo();
  try {
    const result = await validatePrePrReview({ cwd: dir });
    assert.equal(result.ok, false);
    assert.equal(result.code, "pre_pr_review_missing");
    assert.match(result.detail, /dev-loops loop pre-pr-review --verdict/);
    assert.match(result.detail, /PRE-PR-BEFORE-FIRST-PUSH/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a record for the current head passes", async () => {
  const dir = fixtureRepo();
  try {
    record(dir);
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a same-named tag never satisfies the record check; a record for the branch head does", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    record(dir);
    git(dir, "update-ref", "refs/tags/feature", "HEAD");
    commit(dir, "src/a.mjs", "export const a = 3;\n");
    const result = await validatePrePrReview({ cwd: dir, head: "feature" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "pre_pr_review_missing");
    record(dir);
    assert.equal((await validatePrePrReview({ cwd: dir, head: "feature" })).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with no head argument, a same-named tag at another commit still resolves the branch head", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    git(dir, "update-ref", "refs/tags/feature", "HEAD");
    commit(dir, "src/a.mjs", "export const a = 3;\n");
    record(dir);
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a record for an older head passes when later commits touch docs and tests only, and fails after a logic change", async () => {
  const dir = fixtureRepo();
  try {
    record(dir);
    commit(dir, "docs/note.md", "# note\n");
    commit(dir, "test/a.test.mjs", "export {};\n");
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, true);
    commit(dir, "src/a.mjs", "export const a = 2;\n");
    const result = await validatePrePrReview({ cwd: dir });
    assert.equal(result.ok, false);
    assert.equal(result.code, "pre_pr_review_missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a hand-built or tampered record file fails validation", async () => {
  const dir = fixtureRepo();
  try {
    const { record: written, file } = record(dir);
    writeFileSync(file, JSON.stringify({ ...written, integrity: undefined }));
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, false);
    writeFileSync(file, JSON.stringify({ head: written.head, verdict: "clean", disposition: "none", integrity: "0".repeat(64) }));
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, false);
    writeFileSync(file, JSON.stringify({ ...written, disposition: "all_applied" }));
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the CLI writes the record from git HEAD and takes no head argument", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    let out = "";
    const code = await runCli(["--verdict", "findings_fixed", "--disposition", "all_applied", "--base", "main", "--no-linked-issue", "--self-check-file", selfCheckFile(dir)], { cwd: dir, stdout: { write: (s) => { out += s; } }, stderr: { write() {} } });
    assert.equal(code, 0);
    const result = JSON.parse(out);
    assert.equal(result.head, git(dir, "rev-parse", "HEAD"));
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, true);
    assert.ok(readdirSync(path.dirname(result.file)).includes(`${result.head}.json`));
    assert.equal(JSON.parse(readFileSync(result.file, "utf8")).verdict, "findings_fixed");
    let err = "";
    assert.equal(await runCli(["--head", "abc", "--verdict", "clean", "--disposition", "none"], { cwd: dir, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } }), 1);
    assert.equal(await runCli(["--verdict", "bogus", "--disposition", "none", "--base", "main", "--no-linked-issue"], { cwd: dir, stdout: { write() {} }, stderr: { write() {} } }), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const prArgs = ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "body"];

test("pr create refuses before gh when no record exists, and a failing validator never reaches gh", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "branch", "feature");
    await assert.rejects(() => createPr(prArgs, { cwd: dir, env: { PATH: process.env.PATH }, ghCommand: "false" }), /pre_pr_review_missing: .*loop pre-pr-review/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pr create proceeds past the guard with a valid record, and the --lightweight path needs one too", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "branch", "feature");
    let calls = 0;
    const validatePrePrReview = () => { calls += 1; return { ok: true }; };
    // gh is the no-op `true`, so create succeeds once the guard passes.
    const env = { PATH: process.env.PATH, DEV_LOOPS_GH_STUB: "1" };
    assert.equal(await createPr(prArgs, { cwd: dir, env, ghCommand: "true", validatePrePrReview }), 0);
    assert.equal(calls, 1);
    await assert.rejects(() => createPr([...prArgs, "--lightweight"], { cwd: dir, env: { PATH: process.env.PATH }, ghCommand: "false" }), /pre_pr_review_missing/);
    assert.equal(await createPr([...prArgs, "--lightweight"], { cwd: dir, env, ghCommand: "true", validatePrePrReview }), 0);
    assert.equal(calls, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a record file copied to another head's name fails (the record must name that head)", async () => {
  const dir = fixtureRepo();
  try {
    const { file } = record(dir);
    commit(dir, "src/a.mjs", "export const a = 2;\n");
    copyFileSync(file, path.join(path.dirname(file), `${git(dir, "rev-parse", "HEAD")}.json`));
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("renaming logic into the test tree after the record does not reuse it", async () => {
  const dir = fixtureRepo();
  try {
    record(dir);
    mkdirSync(path.join(dir, "test"));
    git(dir, "mv", "src/a.mjs", "test/a.test.mjs");
    git(dir, "commit", "-q", "-m", "move logic into tests");
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an explicit head is resolved (owner prefix stripped by pr create) instead of the checked-out HEAD", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    record(dir);
    git(dir, "checkout", "-q", "main");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, false);
    assert.equal((await validatePrePrReview({ cwd: dir, head: "feature" })).ok, true);
    assert.equal((await validatePrePrReview({ cwd: dir, head: "no-such-branch" })).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pr create validates the --head branch with a real record, ignoring the checked-out HEAD", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    record(dir);
    git(dir, "checkout", "-q", "main");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    const env = { PATH: process.env.PATH };
    await assert.rejects(() => createPr(["--repo", "owner/repo", "--base", "main", "--title", "t", "--body", "body"], { cwd: dir, env, ghCommand: "false" }), /pre_pr_review_missing/);
    assert.equal(await createPr(["--repo", "owner/repo", "--base", "main", "--head", "someone:feature", "--title", "t", "--body", "body"], { cwd: dir, env: { ...env, DEV_LOOPS_GH_STUB: "1" }, ghCommand: "true" }), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const withRepo = (fn) => async () => {
  const dir = fixtureRepo();
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const onFeature = (dir) => git(dir, "checkout", "-q", "-b", "feature");
const feature = { head: "feature", base: "main" };

test("a plan-doc promotion branch (docs/phases/**/*.md only) needs no record, but skills prose and logic do", withRepo(async (dir) => {
  onFeature(dir);
  commit(dir, "docs/phases/p.md", "# plan\n");
  assert.deepEqual(await validatePrePrReview({ cwd: dir, ...feature }), { ok: true, head: git(dir, "rev-parse", "HEAD"), planDocOnly: true });
  commit(dir, "skills/docs/contract.md", "# contract\n");
  assert.equal((await validatePrePrReview({ cwd: dir, ...feature })).ok, false);
}));

test("a branch changing only skills/**/SKILL.md or a code file with base and no record is refused", withRepo(async (dir) => {
  onFeature(dir);
  commit(dir, "skills/x/SKILL.md", "# skill\n");
  assert.equal((await validatePrePrReview({ cwd: dir, ...feature })).code, "pre_pr_review_missing");
  git(dir, "reset", "-q", "--hard", "main");
  commit(dir, "src/b.mjs", "export const b = 1;\n");
  assert.equal((await validatePrePrReview({ cwd: dir, ...feature })).ok, false);
}));

test("configured classify rules apply: a docs-tree .md the repo classifies as code is not exempt", withRepo(async (dir) => {
  onFeature(dir);
  commit(dir, "docs/phases/p.md", "# plan\n");
  const rules = compileClassifyRules({ extensions: { code: [".md"] } });
  assert.equal((await validatePrePrReview({ cwd: dir, ...feature, rules })).ok, false);
  record(dir);
  commit(dir, "docs/phases/q.md", "# more\n");
  assert.equal((await validatePrePrReview({ cwd: dir, head: "feature", rules })).ok, false);
  assert.equal((await validatePrePrReview({ cwd: dir, head: "feature" })).ok, true);
}));

test("a record outside base..head is not reused as an ancestor record; an unresolvable base falls back to the ancestor scan", withRepo(async (dir) => {
  record(dir);
  onFeature(dir);
  commit(dir, "test/a.test.mjs", "export {};\n");
  assert.equal((await validatePrePrReview({ cwd: dir, ...feature })).ok, false);
  assert.equal((await validatePrePrReview({ cwd: dir, head: "feature", base: "no-such-base" })).ok, true);
}));

test("local and origin head: same commit passes, only origin passes, a divergence is refused", withRepo(async (dir) => {
  onFeature(dir);
  commit(dir, "src/b.mjs", "export const b = 1;\n");
  record(dir);
  const reviewed = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/feature", reviewed);
  assert.equal((await validatePrePrReview({ cwd: dir, head: "feature" })).ok, true);
  commit(dir, "src/c.mjs", "export const c = 1;\n");
  git(dir, "update-ref", "refs/remotes/origin/feature", git(dir, "rev-parse", "HEAD"));
  git(dir, "reset", "-q", "--hard", reviewed);
  const diverged = await validatePrePrReview({ cwd: dir, head: "feature" });
  assert.equal(diverged.ok, false);
  assert.match(diverged.detail, /different commits/);
  git(dir, "update-ref", "refs/remotes/origin/feature", reviewed);
  git(dir, "checkout", "-q", "main");
  git(dir, "branch", "-D", "feature");
  assert.equal((await validatePrePrReview({ cwd: dir, head: "feature" })).ok, true);
}));

test("the pr create refusal envelope on stderr carries the typed code", withRepo(async (dir) => {
  git(dir, "branch", "feature");
  const result = await runNode(path.resolve("scripts/github/create-pr.mjs"), ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "b"], { cwd: dir });
  assert.equal(JSON.parse(result.stderr.trim().split("\n").pop()).code, "pre_pr_review_missing");
}));

test("without --head the checked-out branch is compared with origin/<branch>: a divergence is refused", withRepo(async (dir) => {
  onFeature(dir);
  commit(dir, "src/b.mjs", "export const b = 1;\n");
  record(dir);
  const reviewed = git(dir, "rev-parse", "HEAD");
  commit(dir, "src/c.mjs", "export const c = 1;\n");
  git(dir, "update-ref", "refs/remotes/origin/feature", git(dir, "rev-parse", "HEAD"));
  git(dir, "reset", "-q", "--hard", reviewed);
  const diverged = await validatePrePrReview({ cwd: dir });
  assert.equal(diverged.ok, false);
  assert.match(diverged.detail, /different commits/);
}));

test("only docs/phases markdown is exempt: an ADR under docs/decisions needs a record", withRepo(async (dir) => {
  onFeature(dir);
  commit(dir, "docs/decisions/0001-x.md", "# adr\n");
  assert.equal((await validatePrePrReview({ cwd: dir, ...feature })).ok, false);
}));

test("classify rules are loaded from .devloops at the repo root, also when run from a subdirectory", withRepo(async (dir) => {
  writeFileSync(path.join(dir, ".devloops"), JSON.stringify({ version: 1, classify: { extensions: { code: [".md"] } } }));
  onFeature(dir);
  commit(dir, "docs/phases/p.md", "# plan\n");
  const sub = path.join(dir, "src");
  assert.equal((await validatePrePrReview({ cwd: sub, ...feature })).ok, false);
}));

test("diff.relative=true does not hide changes outside a subdirectory cwd", withRepo(async (dir) => {
  git(dir, "config", "diff.relative", "true");
  record(dir);
  commit(dir, "docs/note.md", "# note\n");
  commit(dir, "test/a.test.mjs", "export {};\n");
  assert.equal((await validatePrePrReview({ cwd: dir })).ok, true);
  assert.equal((await validatePrePrReview({ cwd: path.join(dir, "docs") })).ok, true);
  commit(dir, "src/a.mjs", "export const a = 2;\n");
  for (const sub of ["docs", "test"]) {
    const result = await validatePrePrReview({ cwd: path.join(dir, sub) });
    assert.equal(result.ok, false);
    assert.equal(result.code, "pre_pr_review_missing");
  }
}));

test("a docs/phases-only branch validates from a subdirectory with diff.relative=true", withRepo(async (dir) => {
  git(dir, "config", "diff.relative", "true");
  onFeature(dir);
  commit(dir, "docs/phases/p.md", "# plan\n");
  commit(dir, "docs/phases/q.md", "# plan\n");
  assert.equal((await validatePrePrReview({ cwd: path.join(dir, "docs/phases"), ...feature })).planDocOnly, true);
  commit(dir, "src/a.mjs", "export const a = 2;\n");
  assert.equal((await validatePrePrReview({ cwd: path.join(dir, "docs"), ...feature })).ok, false);
}));

// PRE-PR-DEVELOPER-SELF-CHECK
const IDS = await (async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    return await requiredSelfCheckIds(dir, "main");
  } finally { rmSync(dir, { recursive: true, force: true }); }
})();
function selfCheckFile(dir, entries = IDS.map((id) => ({ id, status: "done", evidence: `${id} evidence` }))) {
  const file = path.join(dir, "self-check.json");
  writeFileSync(file, typeof entries === "string" ? entries : JSON.stringify(entries));
  return file;
}

test("record mode refuses with pre_pr_self_check_missing for a missing flag, file, id or empty evidence, and stores a valid self-check", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    const base = ["--verdict", "clean", "--disposition", "none", "--base", "main", "--no-linked-issue"];
    const refuse = async (extra) => {
      let err = "";
      assert.equal(await runCli([...base, ...extra], { cwd: dir, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } }), 1);
      assert.equal(JSON.parse(err).code, "pre_pr_self_check_missing");
    };
    await refuse([]);
    await refuse(["--self-check-file", path.join(dir, "nope.json")]);
    await refuse(["--self-check-file", selfCheckFile(dir, "{not json")]);
    await refuse(["--self-check-file", selfCheckFile(dir, "{}")]);
    await refuse(["--self-check-file", selfCheckFile(dir, [{ id: "tests", status: "done", evidence: "e" }])]);
    await refuse(["--self-check-file", selfCheckFile(dir, [...IDS.map((id) => ({ id, status: "done", evidence: "e" })), { id: "angle:nope", status: "done", evidence: "e" }])]);
    await refuse(["--self-check-file", selfCheckFile(dir, [...IDS, IDS[0]].map((id) => ({ id, status: "done", evidence: "e" })))]);
    await refuse(["--self-check-file", selfCheckFile(dir, IDS.slice(1).map((id) => ({ id, status: "na", evidence: "e" })))]);
    await refuse(["--self-check-file", selfCheckFile(dir, IDS.map((id) => ({ id, status: "done", evidence: "  " })))]);
    await refuse(["--self-check-file", selfCheckFile(dir, IDS.map((id) => ({ id, status: "maybe", evidence: "e" })))]);
    let out = "";
    assert.equal(await runCli([...base, "--self-check-file", selfCheckFile(dir)], { cwd: dir, stdout: { write: (s) => { out += s; } }, stderr: { write() {} } }), 0);
    assert.deepEqual(JSON.parse(readFileSync(JSON.parse(out).file, "utf8")).selfCheck.map((e) => e.id), IDS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the required self-check ids are the resolved draft_gate angle ids plus the checklist ids of the selected angles, and a missing angle or checklist id refuses", async () => {
  const angleIds = IDS.filter((id) => id.startsWith("angle:"));
  assert.ok(angleIds.length > 0, "the default config resolves at least one draft_gate angle");
  assert.deepEqual(IDS.filter((id) => !id.startsWith("angle:")), ["C1", "C2", "C3", "C4", "K1", "CS1", "CS2", "A4", "I1", "I2", "S1", "A3", "A6", "P1", "P2", "K2"]);
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    let err = "";
    const code = await runCli(["--verdict", "clean", "--disposition", "none", "--base", "main", "--no-linked-issue", "--self-check-file", selfCheckFile(dir, IDS.filter((id) => id !== angleIds[0]).map((id) => ({ id, status: "done", evidence: "e" })))], { cwd: dir, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code, 1);
    assert.match(JSON.parse(err).message ?? err, new RegExp(angleIds[0]));
    assert.equal(JSON.parse(err).code, "pre_pr_self_check_missing");
    err = "";
    const code2 = await runCli(["--verdict", "clean", "--disposition", "none", "--base", "main", "--no-linked-issue", "--self-check-file", selfCheckFile(dir, IDS.filter((id) => id !== "K2").map((id) => ({ id, status: "done", evidence: "e" })))], { cwd: dir, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code2, 1);
    assert.match(JSON.parse(err).message ?? err, /K2/);
    assert.equal(JSON.parse(err).code, "pre_pr_self_check_missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("record mode derives the required ids from the repo-root config when run from a subdirectory, and fails closed on a config load error", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    const config = (angles) => writeFileSync(path.join(dir, ".devloops"), JSON.stringify({ version: 1, gates: { draft: { angles } } }));
    config([{ name: "correctness", "developer-checklist": ["Z1: check it"] }]);
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    const sub = path.join(dir, "src");
    const base = ["--verdict", "clean", "--disposition", "none", "--base", "main", "--no-linked-issue"];
    const attempt = async (entries) => {
      let err = "";
      const code = await runCli([...base, "--self-check-file", selfCheckFile(dir, entries)], { cwd: sub, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
      return { code, err: err ? JSON.parse(err) : null };
    };
    const ids = await requiredSelfCheckIds(dir, "main");
    assert.ok(ids.includes("Z1") && ids.includes("C1"));
    assert.equal((await attempt(ids.map((id) => ({ id, status: "done", evidence: "e" })))).code, 0);
    const wrong = await attempt(IDS.map((id) => ({ id, status: "done", evidence: "e" })));
    assert.equal(wrong.code, 1);
    assert.equal(wrong.err.code, "pre_pr_self_check_missing");
    writeFileSync(path.join(dir, ".devloops"), "{not json");
    const broken = await attempt([]);
    assert.equal(broken.code, 1);
    assert.equal(broken.err.code, "pre_pr_self_check_missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("record mode refuses when HEAD moves between the id derivation and the write,", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    const base = ["--verdict", "clean", "--disposition", "none", "--no-linked-issue"];
    const attempt = async (extra, io = {}) => {
      let err = "";
      const ids = await requiredSelfCheckIds(dir, "main");
      const code = await runCli([...base, ...extra, "--self-check-file", selfCheckFile(dir, ids.map((id) => ({ id, status: "done", evidence: "e" })))], { cwd: dir, stdout: { write() {} }, stderr: { write: (s) => { err += s; } }, ...io });
      return { code, err: err ? JSON.parse(err) : null };
    };
    const moved = await attempt(["--base", "main"], { resolveHead: (cwd) => { const head = git(cwd, "rev-parse", "HEAD").trim(); commit(dir, "src/c.mjs", "export const c = 1;\n"); return head; } });
    assert.equal(moved.code, 1);
    assert.equal(moved.err.code, "pre_pr_self_check_missing");
    assert.match(JSON.stringify(moved.err), /HEAD moved/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// rationale text and the issue-branch refusal
async function cli(dir, args) {
  let out = "";
  let err = "";
  const code = await runCli(args, { cwd: dir, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err: err ? JSON.parse(err) : null };
}
const recordArgs = ["--verdict", "findings_fixed", "--disposition", "rationale_recorded", "--base", "main", "--no-linked-issue"];

test("rationale_recorded without --rationale-file, with an unreadable file or with a whitespace-only file is refused with a recovery naming the flag", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    const sc = selfCheckFile(dir);
    const blank = path.join(dir, "blank.txt");
    writeFileSync(blank, " \n\t\n");
    for (const [extra, pattern] of [[[], /requires --rationale-file/u], [["--rationale-file", path.join(dir, "missing.txt")], /cannot read --rationale-file/u], [["--rationale-file", blank], /is empty/u]]) {
      const r = await cli(dir, [...recordArgs.map((a) => (a === "main" ? "no-such-ref" : a)), "--self-check-file", sc, ...extra]);
      assert.equal(r.code, 1);
      assert.match(r.err.error, pattern);
      assert.match(r.err.recovery, /--rationale-file/u);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a non-empty --rationale-file is stored trimmed as rationale and the record still validates", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "feature");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    const file = path.join(dir, "why.txt");
    writeFileSync(file, "\n  Declined: out of scope.  \n");
    const r = await cli(dir, [...recordArgs, "--self-check-file", selfCheckFile(dir), "--rationale-file", file]);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(readFileSync(JSON.parse(r.out).file, "utf8")).rationale, "Declined: out of scope.");
    assert.equal((await validatePrePrReview({ cwd: dir })).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("--no-linked-issue on an issue-<n> branch is refused in record mode and in --scan mode with a recovery naming --body-file and --issue", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "issue-12");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    for (const args of [["--verdict", "clean", "--disposition", "none", "--base", "main", "--no-linked-issue", "--self-check-file", selfCheckFile(dir)], ["--scan", "--base", "main", "--no-linked-issue"]]) {
      const r = await cli(dir, args);
      assert.equal(r.code, 1);
      assert.match(r.err.recovery, /--body-file/u);
      assert.match(r.err.recovery, /--issue 12/u);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("--no-linked-issue is accepted in --scan mode on a detached HEAD", async () => {
  const dir = fixtureRepo();
  try {
    git(dir, "checkout", "-q", "-b", "issue-12");
    commit(dir, "src/b.mjs", "export const b = 1;\n");
    git(dir, "checkout", "-q", "--detach");
    const r = await cli(dir, ["--scan", "--base", "main", "--no-linked-issue"]);
    assert.equal(r.code, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
