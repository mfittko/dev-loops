import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runNodeWithPrePrRecord, writeGhStub as writeGhStubHelper, initSizeBudgetFixtureRepo as initBareFixtureRepo, repeatedLinesContent, runGitFixture } from "../_helpers.mjs";

import { detectClosingKeyword, extractClosingIssueNumber } from "@dev-loops/core/github/closing-ref-guard";
import { createPr, resolveBaseDefault } from "../../scripts/github/create-pr.mts";
import { buildCreatePrArgs } from "../../scripts/github/_pr-create-plan.mts";
import { hasSpikePrMarker } from "../../scripts/github/_spike-pr-marker.mts";
import { renderPrChecklistSections } from "@dev-loops/core/loop/pr-body-spec";
import { writePrePrReviewRecord } from "../../scripts/loop/_pre-pr-review-record.mts";
import { formatCliError } from "../../scripts/lib/format-cli-error.mts";

const createPrMain = (argv, runtime) => createPr(argv, { stdout: process.stdout, stderr: process.stderr, ...runtime });

// Fixtures opt in to the changelog rule (`changelog.required: true`); the default-off cases use `initBareFixtureRepo`.
const CHANGELOG_OPT_IN = "changelog:\n  required: true\n";
const initSizeBudgetFixtureRepo = (cwd, opts = {}) => initBareFixtureRepo(cwd, { ...opts, devloopsYaml: `${opts.devloopsYaml ?? "version: 1\n"}${CHANGELOG_OPT_IN}` });

// Records a clean pre-PR review at `ref` (checks it out, writes, returns to the previous branch).
function writeFeatureRecord(cwd, ref) {
  runGitFixture(cwd, ["checkout", "-q", "--detach", ref]);
  writePrePrReviewRecord({ cwd, verdict: "clean", disposition: "none" });
  runGitFixture(cwd, ["checkout", "-q", "main"]);
}

// ADR-TRIPWIRE-EARLY-SURFACE appends one `{adrTripwire,sizeBudget}` JSON line after gh stdout.
const withoutEarlySurface = (stdout) => stdout.split("\n").filter((line) => !line.startsWith("{\"adrTripwire\"")).join("\n");
// `pr create` reports changelog, comment-discipline and PR-body findings as stderr warnings (ADR 4129).
const CHANGELOG_WARNING = /\[create-pr\] warning: LIFECYCLE-CHANGELOG-COMPLETENESS/;
async function createWithWarnings(argv, runtime) {
  const write = process.stderr.write;
  let stderr = "";
  process.stderr.write = (chunk) => { stderr += chunk; return true; };
  try { return { code: await createPrMain(argv, runtime), stderr }; } finally { process.stderr.write = write; }
}
const scriptPath = path.resolve("scripts/github/create-pr.mts");
const runNode = (args = [], options = {}) => runNodeWithPrePrRecord(scriptPath, args, options);

test("create-pr without changelog.required creates the PR for a code diff and prints the skip notice", async () => {
  for (const title of ["chore: x", "feat: x", "fix: x"]) {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-off-"));
    try {
      await initBareFixtureRepo(cwd, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" },
        { path: "changes/README.md", content: "readme\n" }, { path: "CHANGELOG.md", content: "# Changelog\n\n## Unreleased\n" }] });
      const { env } = await writeGhStub(cwd, [{}]);
      const result = await runNode(["--base", "main", "--head", "feature", "--title", title, "--body", "notes"], { cwd, env });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /changelog completeness check skipped: changelog\.required is not set \(LIFECYCLE-CHANGELOG-COMPLETENESS\)/);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
});

test("create-pr keeps stderr JSON-only when a later check refuses after the changelog skip", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-off-refuse-"));
  try {
    await initBareFixtureRepo(cwd, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" }] });
    const { env } = await writeGhStub(cwd, [{}]);
    const result = await runNode(["--base", "main", "--head", "feature", "--title", "chore: x", "--body", "Closes #5"], { cwd, env });
    assert.notEqual(result.code, 0);
    assert.doesNotThrow(() => JSON.parse(result.stderr), result.stderr);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("create-pr keeps stderr JSON-only when a later check refuses with a pending changelog warning", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-on-refuse-"));
  try {
    await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" }] });
    const { env } = await writeGhStub(cwd, [{}]);
    const result = await runNode(["--base", "main", "--head", "feature", "--title", "chore: x", "--body", "Closes #5"], { cwd, env });
    assert.equal(result.code, 1, result.stderr);
    assert.doesNotThrow(() => JSON.parse(result.stderr), result.stderr);
    assert.doesNotMatch(result.stderr, /\[create-pr\] warning:/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("create-pr with changelog.required creates the PR and warns for a code diff without a note", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-on-"));
  try {
    await initSizeBudgetFixtureRepo(cwd);
    const { env, ghLogPath } = await writeGhStub(cwd, [{}]);
    const result = await runNode(["--base", "main", "--head", "feature", "--title", "chore: x", "--body", "notes"], { cwd, env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, CHANGELOG_WARNING);
    assert.match(result.stderr, /CI \(test:docs\) stays the fail-closed check/);
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("create-pr checks changelog format and title before any GitHub write", async () => {
  for (const { length, crlf } of [{ length: null }, { length: 201 }, { length: 200 }, { length: 200, crlf: true }]) {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-"));
    try {
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" },
        ...(crlf ? [{ path: "CHANGELOG.md", content: "# Changelog\n\n## Unreleased\n\n- Existing note (#1)\n" }] : []),
        ...(length === null ? [] : [{ path: "changes/note.md", content: `- ${"x".repeat(length - 7)} (#1)\n` }])] });
      if (crlf) {
        runGitFixture(cwd, ["config", "core.autocrlf", "true"]);
        for (const file of ["CHANGELOG.md", "changes/note.md"]) {
          await rm(path.join(cwd, file));
          runGitFixture(cwd, ["checkout", "--", file]);
          assert.ok((await readFile(path.join(cwd, file), "utf8")).includes("\r\n"));
          assert.ok(!runGitFixture(cwd, ["show", `HEAD:${file}`]).includes("\r"));
        }
        assert.equal(runGitFixture(cwd, ["status", "--porcelain"]), "");
      }
      const base = runGitFixture(cwd, ["rev-parse", "origin/main"]).slice(0, 12);
      const { env, ghLogPath } = await writeGhStub(cwd, [{}]);
      const result = await runNode(["--base", "main", "--head", "feature", "--title", "fix(local): validate notes", "--body", "notes"], { cwd, env });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(CHANGELOG_WARNING.test(result.stderr), length !== 200, result.stderr);
      if (length !== 200) assert.ok(result.stderr.includes(base));
      assert.equal((await readGhCalls(ghLogPath)).length, 1);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
});

for (const input of ["changes/note.md", "changes/other.md", "CHANGELOG.md"]) {
  test(`create-pr warns for an uncommitted correction to committed ${input}`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-dirty-"));
    try {
      const invalid = `- ${"x".repeat(194)} (#1)\n`;
      const valid = `- ${"x".repeat(193)} (#1)\n`;
      const content = (body) => input === "CHANGELOG.md" ? `# Changelog\n\n## Unreleased\n\n${body}` : body;
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [
        { path: "changes/note.md", content: input === "changes/note.md" ? invalid : valid },
        ...(input === "changes/note.md" ? [] : [{ path: input, content: content(invalid) }]),
      ] });
      await writeFile(path.join(cwd, input), content(valid));
      const base = runGitFixture(cwd, ["rev-parse", "origin/main"]);
      const { env, ghLogPath } = await writeGhStub(cwd, [{}]);
      const { code, stderr } = await createWithWarnings(["--base", "main", "--title", "fix(local): validate notes", "--body", "notes"], {
        cwd, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}),
      });
      assert.equal(code, 0);
      assert.match(stderr, CHANGELOG_WARNING);
      assert.match(stderr, /differs from HEAD/);
      assert.ok(stderr.includes(base));
      assert.equal((await readGhCalls(ghLogPath)).length, 1);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

test("create-pr honors chore title over fix commits and compares head OIDs", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-changelog-title-"));
  try {
    await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" }] });
    runGitFixture(cwd, ["commit", "--amend", "-qm", "fix(docs): note"]);
    const { env } = await writeGhStub(cwd, [{}]);
    const result = await runNode(["--base", "main", "--head", "feature", "--title=chore(docs): note", "--body", "notes"], { cwd, env });
    assert.equal(result.code, 0, result.stderr);
    runGitFixture(cwd, ["branch", "different", "origin/main"]);
    const code = await createPrMain(["--base", "main", "--head", "different", "-t", "fix(docs): note", "--body", "notes"], {
      cwd, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}),
    });
    assert.equal(code, 0);
    runGitFixture(cwd, ["branch", "same"]);
    const warned = await createWithWarnings(["--base", "main", "--head", "same", "-t", "fix(docs): note", "--body", "notes"], {
      cwd, env, validatePrePrReview: async () => ({ ok: true }),
    });
    assert.equal(warned.code, 0);
    assert.match(warned.stderr, CHANGELOG_WARNING);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

for (const { name, titleArgs, fragment, allowed } of [
  { name: "last chore title", titleArgs: ["--title", "fix(docs): note", "--title", "chore(docs): note"], allowed: true },
  { name: "last fix title", titleArgs: ["--title", "chore(docs): note", "--title", "fix(docs): note"], allowed: false },
  { name: "attached short fix title", titleArgs: ["-tfix(docs): note"], allowed: false },
  { name: "equals short fix title", titleArgs: ["-t=fix(docs): note"], allowed: false },
  { name: "attached short fix title with fragment", titleArgs: ["-tfix(docs): note"], fragment: true, allowed: true },
  { name: "equals short fix title with fragment", titleArgs: ["-t=fix(docs): note"], fragment: true, allowed: true },
  { name: "nonconventional attached short title", titleArgs: ["-tfix(docs):note"], allowed: true },
  { name: "nonconventional equals short title", titleArgs: ["-t=fix(docs):note"], allowed: true },
]) {
  test(`create-pr effective title: ${name}`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-effective-title-"));
    try {
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" },
        ...(fragment ? [{ path: "changes/note.md", content: "- Record the note (#1)\n" }] : [])] });
      runGitFixture(cwd, ["commit", "--amend", "-qm", "chore(docs): note"]);
      const { env, ghLogPath } = await writeGhStub(cwd, [{}]);
      const argv = ["--base", "main", ...titleArgs, "--body", "notes"];
      const runtime = { cwd, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}) };
      if (allowed) {
        assert.equal(await createPrMain(argv, runtime), 0);
        assert.ok((await readGhCalls(ghLogPath))[0].includes(titleArgs.at(-1)), "title flags reach gh unchanged");
      } else {
        const warned = await createWithWarnings(argv, runtime);
        assert.equal(warned.code, 0);
        assert.match(warned.stderr, CHANGELOG_WARNING);
        assert.equal((await readGhCalls(ghLogPath)).length, 1);
      }
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

for (const { name, args, fragment = false, fragmentOnBase = false, allowed = false, defaultHead = false } of [
  { name: "repeated head and base with fragment", args: ["--head", "different", "--head", "feature", "--base", "earlier", "--base", "main"], fragment: true, allowed: true },
  { name: "attached short head and base with fragment", args: ["-Hfeature", "-Bmain"], fragment: true, allowed: true },
  { name: "equals short head and base with fragment", args: ["-H=feature", "-B=main"], fragment: true, allowed: true },
  { name: "repeated head without fragment", args: ["--base", "main", "--head", "different", "--head", "feature"] },
  { name: "repeated base with fragment already on main", args: ["--head", "feature", "--base", "earlier", "--base", "main"], fragment: true, fragmentOnBase: true },
  { name: "attached short head and base without fragment", args: ["-Hfeature", "-Bmain"] },
  { name: "equals short head and base without fragment", args: ["-H=feature", "-B=main"] },
  { name: "final empty long head uses checkout without fragment", args: ["--base", "main", "--head", "different", "--head="], defaultHead: true },
  { name: "final empty short head uses checkout without fragment", args: ["--base", "main", "--head", "different", "-H="], defaultHead: true },
]) {
  test(`create-pr effective comparison: ${name}`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-effective-comparison-"));
    try {
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" },
        ...(fragment ? [{ path: "changes/note.md", content: "- Record the note (#1)\n" }] : [])] });
      runGitFixture(cwd, ["branch", "earlier", "origin/main"]);
      runGitFixture(cwd, ["branch", "different", "origin/main"]);
      if (fragmentOnBase) {
        runGitFixture(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        await writeFile(path.join(cwd, "docs/note.md"), "updated note\n");
        runGitFixture(cwd, ["commit", "-qam", "chore(docs): update note"]);
      }
      runGitFixture(cwd, ["checkout", "-qb", "feature"]);
      const { env, ghLogPath, fetchLog } = await writeGhStub(cwd, [{}]);
      const argv = [...args, "--title", "fix(docs): note", "--body", "notes"];
      const checks = [];
      const runtime = { cwd, env,
        validatePrePrReview: async ({ head, base }) => {
          assert.equal(head, defaultHead ? undefined : "feature");
          assert.equal(base, "main");
          checks.push("review");
          return { ok: true };
        },
        evaluateEarlySurface: async ({ head, baseRefName }) => {
          assert.equal(head, defaultHead ? "HEAD" : "refs/heads/feature");
          assert.equal(baseRefName, "main");
          checks.push("early");
          return {};
        },
      };
      if (allowed) {
        assert.equal(await createPrMain(argv, runtime), 0);
        assert.deepEqual((await readGhCalls(ghLogPath))[0], ["pr", "create", ...argv, "--assignee", "@me", "--draft"]);
        assert.deepEqual(checks, ["review", "early"]);
      } else {
        const warned = await createWithWarnings(argv, runtime);
        assert.equal(warned.code, 0);
        assert.match(warned.stderr, CHANGELOG_WARNING);
        assert.equal((await readGhCalls(ghLogPath)).length, 1);
        assert.deepEqual(checks, ["review", "early"]);
      }
      assert.equal(await readFile(fetchLog, "utf8"), "fetch -- origin +refs/heads/main:refs/remotes/origin/main\n");
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

for (const args of [["--base="], ["-B="], ["--base", ""], ["-B", ""], ["--base", " "]]) {
  test(`create-pr final empty base refuses before fetch: ${JSON.stringify(args)}`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-empty-base-"));
    try {
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" }] });
      runGitFixture(cwd, ["checkout", "-qb", "feature"]);
      const { env, ghLogPath, fetchLog } = await writeGhStub(cwd, [{}]);
      await assert.rejects(createPrMain(["--base", "main", ...args, "--head", "feature", "--title", "fix(docs): note", "--body", "notes"], {
        cwd, env, validatePrePrReview: async () => { assert.fail("empty base must refuse before preflights"); },
      }), /--base requires a non-empty literal branch name/);
      assert.deepEqual(await readGhCalls(ghLogPath), []);
      await assert.rejects(readFile(fetchLog, "utf8"), { code: "ENOENT" });
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

test("create-pr final empty head keeps the checkout closing-reference guard", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-empty-head-"));
  try {
    await initSizeBudgetFixtureRepo(cwd);
    runGitFixture(cwd, ["checkout", "-qb", "issue-2335"]);
    const { env, ghLogPath } = await writeGhStub(cwd, [{}]);
    await assert.rejects(createPrMain(["--base", "main", "--head", "issue-2340", "--head=", "--body", "Closes #2340"], {
      cwd, env, validatePrePrReview: async () => { assert.fail("closing mismatch must refuse before pre-PR review"); },
    }), /2335/);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("create-pr stops when a step gives no fact, so no step is asked twice", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-no-fact-"));
  try {
    await initSizeBudgetFixtureRepo(cwd);
    const { env, ghLogPath } = await writeGhStub(cwd, [{}]);
    let asked = 0;
    await assert.rejects(createPrMain(["--base", "main", "--body", "x"], {
      cwd, env, validatePrePrReview: async () => { assert.equal(asked++, 0, "the step was asked twice"); },
    }), /the step review returned nothing/);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

for (const base of ["main", "origin/main", "release/v1"]) {
  test(`create-pr literal base accepts ${base}`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-literal-base-"));
    try {
      const branch = base.replace(/^origin\//u, "");
      await initSizeBudgetFixtureRepo(cwd, { baseBranch: branch, headFiles: [{ path: "docs/note.md", content: "note\n" }] });
      const { env, fetchLog } = await writeGhStub(cwd, [{}]);
      assert.equal(await createPrMain(["--base", base, "--title", "chore(docs): note", "--body", "notes"], {
        cwd, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}),
      }), 0);
      assert.equal(await readFile(fetchLog, "utf8"), `fetch -- origin +refs/heads/${branch}:refs/remotes/origin/${branch}\n`);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

for (const base of ["main:refs/heads/unrelated", "--tags", "main~1"]) {
  test(`create-pr literal base refuses ${base} before fetch`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-invalid-base-"));
    try {
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" }] });
      const before = runGitFixture(cwd, ["show-ref"]);
      const { env, fetchLog, ghLogPath } = await writeGhStub(cwd, [{}]);
      await assert.rejects(createPrMain([`--base=${base}`, "--body", "notes"], {
        cwd, env, validatePrePrReview: async () => ({ ok: true }),
      }), /literal branch name/);
      await assert.rejects(readFile(fetchLog), { code: "ENOENT" });
      assert.equal(runGitFixture(cwd, ["show-ref"]), before);
      assert.deepEqual(await readGhCalls(ghLogPath), []);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

for (const tracking of ["missing", "stale"]) {
  test(`create-pr fetches literal plus-prefixed base with ${tracking} tracking ref`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-plus-base-"));
    try {
      await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" }] });
      const selected = runGitFixture(cwd, ["rev-parse", "origin/main"]);
      const main = runGitFixture(cwd, ["rev-parse", "HEAD"]);
      runGitFixture(cwd, ["branch", "+main", selected]);
      const remote = path.join(cwd, "remote.git");
      runGitFixture(cwd, ["clone", "-q", "--bare", cwd, remote]);
      runGitFixture(cwd, ["remote", "add", "origin", remote]);
      if (tracking === "stale") runGitFixture(cwd, ["update-ref", "refs/remotes/origin/+main", main]);
      const { env, fetchLog, ghLogPath } = await writeGhStub(cwd, [{}], { realFetch: true });
      const warned = await createWithWarnings(["--base=+main", "--title", "fix(docs): note", "--body", "notes"], {
        cwd, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}),
      });
      assert.equal(warned.code, 0);
      assert.match(warned.stderr, CHANGELOG_WARNING);
      assert.equal(runGitFixture(cwd, ["rev-parse", "origin/+main"]), selected);
      assert.equal(runGitFixture(cwd, ["rev-parse", "refs/heads/main"]), main);
      assert.equal(runGitFixture(cwd, ["rev-parse", "origin/main"]), selected);
      assert.equal(await readFile(fetchLog, "utf8"), "fetch -- origin +refs/heads/+main:refs/remotes/origin/+main\n");
      assert.equal((await readGhCalls(ghLogPath)).length, 1);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
}

test("create-pr isolates fetch, OID and changelog Git calls from decoy overrides", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-git-override-"));
  const decoy = await mkdtemp(path.join(os.tmpdir(), "create-decoy-"));
  try {
    await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "docs/note.md", content: "note\n" }] });
    await initSizeBudgetFixtureRepo(decoy);
    const remote = path.join(cwd, "remote.git");
    runGitFixture(cwd, ["clone", "-q", "--bare", cwd, remote]);
    runGitFixture(cwd, ["remote", "add", "origin", remote]);
    const { env, fetchLog, ghLogPath } = await writeGhStub(cwd, [{}], { realFetch: true });
    const runtime = { cwd, env: { ...env, GIT_DIR: path.join(decoy, ".git"), GIT_WORK_TREE: decoy,
      GIT_COMMON_DIR: path.join(decoy, ".git"), DEVLOOPS_PR_TITLE: "fix(docs): stale inherited title" },
      validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}) };
    assert.equal(await createPrMain(["--base", "main", "--title", "chore(docs): note", "--body", "notes"], runtime), 0);
    const warned = await createWithWarnings(["--base", "main", "--title", "fix(docs): note", "--body", "notes"], runtime);
    assert.equal(warned.code, 0);
    assert.match(warned.stderr, CHANGELOG_WARNING);
    assert.equal(await readFile(fetchLog, "utf8"), "fetch -- origin +refs/heads/main:refs/remotes/origin/main\nfetch -- origin +refs/heads/main:refs/remotes/origin/main\n");
    assert.equal((await readGhCalls(ghLogPath)).length, 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(decoy, { recursive: true, force: true });
  }
});

test("create-pr fetches only the base before the changelog check, and fails closed on fetch errors", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "create-base-fetch-"));
  try {
    await initSizeBudgetFixtureRepo(cwd, { headFiles: [{ path: "scripts/upstream.mjs", content: repeatedLinesContent(1600) },
      { path: "changes/upstream.md", content: "- Record upstream changes (#1)\n" }] });
    const stale = runGitFixture(cwd, ["rev-parse", "origin/main"]);
    const fetched = runGitFixture(cwd, ["rev-parse", "HEAD"]);
    const remote = path.join(cwd, "remote.git");
    runGitFixture(cwd, ["clone", "-q", "--bare", cwd, remote]);
    runGitFixture(cwd, ["remote", "add", "origin", remote]);
    runGitFixture(cwd, ["checkout", "-qb", "feature"]);
    await writeFile(path.join(cwd, "changes/feature.md"), "- Record the feature (#1)\n");
    runGitFixture(cwd, ["add", "changes"]);
    runGitFixture(cwd, ["commit", "-qm", "fix(local): feature"]);
    const { env, fetchLog, ghLogPath } = await writeGhStub(cwd, [{}], { realFetch: true });
    const runtime = { cwd, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}) };
    assert.notEqual(stale, fetched);
    assert.equal(await createPrMain(["--base", "main", "--title", "fix(local): feature", "--body", "notes"], runtime), 0);
    assert.equal(runGitFixture(cwd, ["rev-parse", "origin/main"]), fetched);
    assert.equal(await readFile(fetchLog, "utf8"), "fetch -- origin +refs/heads/main:refs/remotes/origin/main\n");
    runGitFixture(cwd, ["rm", "changes/feature.md"]);
    runGitFixture(cwd, ["commit", "-qm", "fix(local): remove note"]);
    const warned = await createWithWarnings(["--base", "main", "--title", "fix(local): feature", "--body", "notes"], runtime);
    assert.equal(warned.code, 0);
    assert.match(warned.stderr, CHANGELOG_WARNING);
    assert.ok(warned.stderr.includes(fetched.slice(0, 12)), "changelog uses the fetched merge base, not the stale origin ref");
    runGitFixture(cwd, ["remote", "set-url", "origin", path.join(cwd, "missing.git")]);
    const before = (await readGhCalls(ghLogPath)).length;
    assert.equal(before, 2);
    await assert.rejects(createPrMain(["--base", "main", "--body", "notes"], runtime), (err) => {
      assert.equal(err.code, "base_fetch_failed_before_pr");
      assert.match(err.message, /main.*(?:fatal|repository)/s);
      return true;
    });
    assert.equal((await readGhCalls(ghLogPath)).length, before);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

async function writeGhStub(tempDir, entries, options = {}) {
  const stub = await writeGhStubHelper(tempDir, entries, {
    repeatLastOnOverflow: true,
    logCalls: true,
    ...options,
  });
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gitBin = path.join(tempDir, "fetch-stub");
  await mkdir(gitBin, { recursive: true });
  const fetchLog = path.join(tempDir, "fetch.log");
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(path.join(gitBin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then\n  printf '%s\\n' "$*" >> ${quote(fetchLog)}\n  ${options.realFetch ? ":" : "exit 0"}\nfi\nexec ${quote(realGit)} "$@"\n`);
  await chmod(path.join(gitBin, "git"), 0o755);
  return { ...stub, fetchLog, env: { ...stub.env, PATH: `${gitBin}${path.delimiter}${stub.env.PATH}` } };
}

async function readGhCalls(logPath) {
  const lines = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

// A PR body that satisfies the tracker-backed validate-pr-body-spec contract
// create-pr now enforces at create time (Objective, In scope, Acceptance
// criteria + Definition of done checklists, Non-goals) plus the given closing
// reference. Every success-path fixture that opens a tracker-backed PR must
// carry a conformant body, or the new create-time check fails it closed.
function conformantBody(closingLine = "Closes #123") {
  return [
    "## Objective",
    "Ship the change.",
    "",
    "## In scope",
    "- the change",
    "",
    "## Acceptance criteria",
    "- [ ] it works",
    "",
    "## Definition of done",
    "- [ ] tests pass",
    "",
    "## Non-goals",
    "- unrelated work",
    "",
    closingLine,
  ].join("\n");
}

// The issue read of `pr create` (the render of the AC and DoD sections): a matrix that equals the items of conformantBody.
function issueViewPayload(body = "## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| it works | tests pass |\n") {
  return `${JSON.stringify({ body })}\n`;
}

// #1629: linked-PR guard response with NO open linked PR — the happy path a
// closing-keyword create hits first (detectLinkedIssuePr graphql call) before
// the `gh pr create` call.
function graphqlNoLinkedPrPayload() {
  return `${JSON.stringify({
    data: {
      repository: {
        issue: {
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    },
  })}\n`;
}

// #1629: linked-PR guard response with ONE open linked PR.
function graphqlSingleLinkedPrPayload({ number, url, state = "OPEN" }) {
  return `${JSON.stringify({
    data: {
      repository: {
        issue: {
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                __typename: "ConnectedEvent",
                createdAt: "2026-05-01T10:00:00Z",
                subject: {
                  __typename: "PullRequest",
                  number,
                  state,
                  url,
                  repository: { nameWithOwner: "owner/repo" },
                },
              },
            ],
          },
        },
      },
    },
  })}\n`;
}

// --- detectClosingKeyword unit tests ---

test("detectClosingKeyword returns true for Closes #123 in body", () => {
  assert.equal(detectClosingKeyword("Closes #123"), true);
});

test("detectClosingKeyword returns true for Fixes #456 in body", () => {
  assert.equal(detectClosingKeyword("Summary here. Fixes #456. More text."), true);
});

test("detectClosingKeyword returns false when no closing keyword present", () => {
  assert.equal(detectClosingKeyword("some text without keyword"), false);
});

test("detectClosingKeyword returns false for null/empty/invalid input", () => {
  assert.equal(detectClosingKeyword(null), false);
  assert.equal(detectClosingKeyword(undefined), false);
  assert.equal(detectClosingKeyword(""), false);
  assert.equal(detectClosingKeyword(123), false);
});

test("detectClosingKeyword is case-insensitive", () => {
  assert.equal(detectClosingKeyword("closes #789"), true);
  assert.equal(detectClosingKeyword("FIXES #1"), true);
});

test("detectClosingKeyword scans only first MAX_BODY_SCAN_BYTES", () => {
  const prefix = "x".repeat(16 * 1024);
  assert.equal(detectClosingKeyword(prefix + "Closes #999"), false);
});

// --- extractClosingIssueNumber unit tests (#1626) ---

test("extractClosingIssueNumber returns the issue number from Closes #N", () => {
  assert.equal(extractClosingIssueNumber("Closes #123"), 123);
  assert.equal(extractClosingIssueNumber("Summary. Fixes #456. More."), 456);
});

test("extractClosingIssueNumber returns null when no closing keyword is present", () => {
  assert.equal(extractClosingIssueNumber("some text without keyword"), null);
  assert.equal(extractClosingIssueNumber(null), null);
  assert.equal(extractClosingIssueNumber(""), null);
});

// --- --issue closing-reference enforcement (#1626) ---

test("create-pr --issue <n> with a matching Closes #n succeeds and forwards args without --issue", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-match-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: `${JSON.stringify({ labels: [] })}\n` },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--issue", "123",
      "--body", conformantBody("Closes #123"),
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    const ghCalls = await readGhCalls(ghLogPath);
    assert.equal(ghCalls.length, 4);
    // --issue is consumed by the wrapper, never forwarded to gh.
    assert.equal(ghCalls.every((call) => call.includes("--issue") === false), true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const [title, labelRead, forwarded, warned] of [
  ["forwards --label gate:adversarial when the issue carries it", { stdout: `${JSON.stringify({ labels: [{ name: "gate:adversarial" }] })}\n` }, true, false],
  ["forwards no label when the issue does not carry gate:adversarial", { stdout: `${JSON.stringify({ labels: [{ name: "gate:full" }] })}\n` }, false, false],
  ["warns and forwards no label when the label read fails", { stderr: "boom\n", code: 1 }, false, true],
  ["warns and forwards no label when the label read exits 0 with no JSON", { stdout: "not json\n" }, false, true],
]) {
  test(`create-pr --issue <n> ${title}`, async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-label-"));
    try {
      const { env, ghLogPath } = await writeGhStub(tempDir, [
        { stdout: issueViewPayload() },
        { stdout: graphqlNoLinkedPrPayload() },
        labelRead,
        { stdout: "https://github.com/owner/repo/pull/1\n" },
      ]);
      const result = await runNode(["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "Add feature", "--issue", "123", "--body", conformantBody("Closes #123")], { env });
      assert.equal(result.code, 0, result.stderr);
      const create = (await readGhCalls(ghLogPath)).at(-1);
      assert.equal(create.includes("create"), true);
      assert.equal(create.join(" ").includes("--label gate:adversarial"), forwarded);
      assert.equal(create.includes("--label"), forwarded);
      assert.equal(/\[create-pr\] warning: could not read the labels of issue 123 .*creating the PR without gate:adversarial/.test(result.stderr), warned);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

test("create-pr --issue <n> refuses a missing closing reference before invoking gh (#1626)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-missing-"));
  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--issue", "123",
      "--body", "some text without keyword",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /requires a closing reference.*Closes #123/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --issue <n> refuses a mismatched closing reference before invoking gh (#1626)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-mismatch-"));
  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--issue", "123",
      "--body", "Closes #999",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /mismatched closing reference/);
    assert.match(stderrPayload.error, /#999/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --issue refuses a valueless bare --issue token (#1626)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-bare-"));
  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "Closes #1",
      "--issue",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /--issue must be a positive integer/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --issue refuses non-numeric / zero / negative values (#1626)", async () => {
  for (const bad of ["abc", "0", "-1", "1.5"]) {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-invalid-"));
    try {
      const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
      const result = await runNode([
        "--repo", "owner/repo",
        "--assignee", "@me",
        "--base", "main",
        "--head", "feature",
        "--title", "Add feature",
        "--body", `Closes #1`,
        "--issue", bad,
      ], { env, cwd: tempDir, noRecord: true });
      assert.equal(result.code, 1, `expected exit 1 for --issue ${bad}`);
      assert.match(JSON.parse(result.stderr).error, /--issue must be a positive integer/);
      assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
      assert.deepEqual(await readGhCalls(ghLogPath), []);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
});

test("create-pr --issue accepts the =inline form", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-inline-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--issue=42",
      "--body", conformantBody("Fixes #42"),
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await readGhCalls(ghLogPath)).every((call) => call.includes("--issue") === false), true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// --- integration tests for closing-keyword warning ---

test("create-pr --body with closing keyword emits no stderr warning", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-keyword-ok-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #123"),
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    assert.equal(result.stderr, "");
    assert.equal((await readGhCalls(ghLogPath)).length, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --body without closing keyword emits no warning when --issue is absent (#1626)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-no-keyword-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "some text without keyword",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    // #1626: without --issue the closing keyword is not enforced, so the old
    // advisory warning is gone (a warning is invisible under --jq).
    assert.equal(result.stderr, "");
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --body-file with closing keyword emits no stderr warning", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-bodyfile-keyword-ok-"));

  try {
    const bodyPath = path.join(tempDir, "pr-body.md");
    await writeFile(bodyPath, conformantBody("Closes #123"), "utf8");

    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body-file", bodyPath,
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    assert.equal(result.stderr, "");
    assert.equal((await readGhCalls(ghLogPath)).length, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --body-file without closing keyword emits no warning when --issue is absent (#1626)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-bodyfile-no-keyword-"));

  try {
    const bodyPath = path.join(tempDir, "pr-body.md");
    await writeFile(bodyPath, "Some description without any closing keyword.", "utf8");

    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body-file", bodyPath,
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    assert.equal(result.stderr, "");
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --body-file with an unreadable file fails closed: nonzero exit, clear error, gh never invoked", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-bodyfile-missing-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);

    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body-file", "/nonexistent/path/pr-body.md",
    ], { env, cwd: tempDir, noRecord: true });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ok":false/);
    assert.match(result.stderr, /\/nonexistent\/path\/pr-body\.md/);
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a literal null body (inline, padded and file) and --allow-empty-body overrides without reaching gh (#3305)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-null-body-"));
  try {
    const nullFile = path.join(tempDir, "null.md");
    await writeFile(nullFile, "null\n");
    const base = ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "Add feature"];
    for (const bodyArgs of [["--body", "null"], ["--body", "  null  "], ["--body-file", nullFile]]) {
      const { env, ghLogPath } = await writeGhStub(tempDir, []);
      const result = await runNode([...base, ...bodyArgs], { env, cwd: tempDir, noRecord: true });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /only `null`/);
      assert.equal((await readGhCalls(ghLogPath)).length, 0);
    }
    // An empty inline --body is refused too, with no gh call.
    const { env: emptyEnv, ghLogPath: emptyLog } = await writeGhStub(tempDir, []);
    const empty = await runNode([...base, "--body", ""], { env: emptyEnv, cwd: tempDir, noRecord: true });
    assert.notEqual(empty.code, 0);
    assert.match(empty.stderr, /--body is empty/);
    assert.equal((await readGhCalls(emptyLog)).length, 0);
    // =false keeps the guard on.
    const { env: fEnv, ghLogPath: fLog } = await writeGhStub(tempDir, []);
    const off = await runNode([...base, "--body", "null", "--allow-empty-body=false"], { env: fEnv, cwd: tempDir, noRecord: true });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /only `null`/);
    assert.equal((await readGhCalls(fLog)).length, 0);
    // --allow-empty-body is boolean: a space-form value is refused before gh.
    for (const value of ["false", "true"]) {
      const { env: spEnv, ghLogPath: spLog } = await writeGhStub(tempDir, []);
      const sp = await runNode([...base, "--body", "null", "--allow-empty-body", value], { env: spEnv, cwd: tempDir, noRecord: true });
      assert.notEqual(sp.code, 0);
      assert.match(sp.stderr, /--allow-empty-body is a boolean flag/);
      assert.equal((await readGhCalls(spLog)).length, 0);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --allow-empty-body lets a null body through and is not forwarded to gh (#3305)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-allow-empty-"));
  try {
    await initBareFixtureRepo(tempDir, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" }] });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    for (const flag of ["--allow-empty-body", "--allow-empty-body=true"]) {
      const result = await runNode(["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "Add feature", "--body", "null", flag], { env, cwd: tempDir });
      assert.equal(result.code, 0, result.stderr);
    }
    const calls = await readGhCalls(ghLogPath);
    assert.ok(calls.length > 0, "gh must be reached");
    for (const args of calls) assert.ok(!args.some((a) => a.startsWith("--allow-empty-body")), "--allow-empty-body must not be forwarded to gh");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

const WENT_WRONG_ENTRY = { stdout: "", stderr: "GraphQL: Something went wrong while executing your query.\n", exitCode: 1 };
const WENT_WRONG_ARGS = ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "Add feature", "--body", "x"];

const listed = (...prs) => ({ stdout: JSON.stringify(prs.map((n) => ({ number: n, url: `https://github.com/owner/repo/pull/${n}`, baseRefName: "main", headRepositoryOwner: { login: "owner" }, isCrossRepository: false }))) });

// Runs create-pr against a stub whose create fails with createEntry, then answers the read-back list with listEntry.
async function runWentWrong(listEntry, { args = WENT_WRONG_ARGS, createEntry = WENT_WRONG_ENTRY, branch = "feature" } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-went-wrong-"));
  try {
    await initBareFixtureRepo(tempDir, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" }] });
    execFileSync("git", ["checkout", "-b", branch], { cwd: tempDir });
    const { env, ghLogPath } = await writeGhStub(tempDir, [createEntry, listEntry]);
    const result = await runNode(args, { env, cwd: tempDir });
    return { result, calls: await readGhCalls(ghLogPath) };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
const isCall = (verb) => (c) => c[0] === "pr" && c[1] === verb;
const lastJson = (result) => JSON.parse(result.stderr.trim().split("\n").at(-1));
const headOf = (calls) => {
  const list = calls.find(isCall("list"));
  return list[list.indexOf("--head") + 1];
};

test("create-pr reads back after a 'Something went wrong' error and treats a landed create as success with one create call", async () => {
  const { result, calls } = await runWentWrong(listed(7));
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /https:\/\/github\.com\/owner\/repo\/pull\/7/);
  assert.match(result.stderr, /Something went wrong/);
  assert.match(result.stderr, /\[create-pr\] read-back:/);
  assert.equal(calls.filter(isCall("create")).length, 1);
  assert.equal(headOf(calls), "feature");
});

test("create-pr strips an owner: prefix from --head before the read-back list", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-went-wrong-owner-"));
  const stdoutWrite = process.stdout.write;
  try {
    await initBareFixtureRepo(tempDir, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" }] });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const { env } = await writeGhStub(tempDir, [WENT_WRONG_ENTRY]);
    const listCalls = [];
    process.stdout.write = () => true;
    const code = await createPrMain(WENT_WRONG_ARGS.map((a) => (a === "feature" ? "owner:feature" : a)), {
      cwd: tempDir,
      env,
      evaluateEarlySurface: async () => ({}),
      validatePrePrReview: async () => ({ ok: true }),
      runChild: async (cmd, args) => {
        if (args[1] !== "list") return { code: 0, stdout: "", stderr: "" };
        listCalls.push(args);
        return { code: 0, stdout: listed(7).stdout, stderr: "" };
      },
    });
    assert.equal(code, 0);
    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0][listCalls[0].indexOf("--head") + 1], "feature");
  } finally {
    process.stdout.write = stdoutWrite;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr without --head reads back the current branch", async () => {
  const args = WENT_WRONG_ARGS.filter((a, i) => a !== "--head" && WENT_WRONG_ARGS[i - 1] !== "--head");
  const { result, calls } = await runWentWrong(listed(7), { args, branch: "current-br" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(headOf(calls), "current-br");
});

test("create-pr exits non-zero with a recovery field after a 'Something went wrong' error and no open PR", async () => {
  const { result } = await runWentWrong({ stdout: "[]" });
  assert.notEqual(result.code, 0);
  assert.match(lastJson(result).error, /no open PR was found/);
  assert.match(lastJson(result).recovery, /found no open PR.*view-pr\.mjs --pr <number>/);
});

test("create-pr exits non-zero with a recovery field when the read-back finds two open PRs", async () => {
  const { result } = await runWentWrong(listed(7, 8));
  assert.notEqual(result.code, 0);
  assert.match(lastJson(result).error, /found 2 open PRs/);
  assert.match(lastJson(result).recovery, /Read PR #7 and PR #8 with view-pr\.mjs --pr <number>/);
});

test("create-pr exits non-zero with a recovery field when the read-back list fails", async () => {
  const { result } = await runWentWrong({ stdout: "", stderr: "boom\n", exitCode: 1 });
  assert.notEqual(result.code, 0);
  assert.match(lastJson(result).error, /could not be read/);
  assert.match(lastJson(result).recovery, /view-pr\.mjs/);
});

test("create-pr does not treat an open PR on another base as a landed create", async () => {
  const other = { stdout: JSON.stringify([{ number: 9, url: "https://github.com/owner/repo/pull/9", baseRefName: "develop", headRepositoryOwner: { login: "owner" }, isCrossRepository: false }]) };
  const { result } = await runWentWrong(other);
  assert.notEqual(result.code, 0);
  assert.match(lastJson(result).error, /no open PR was found/);
});

test("create-pr does not treat an open PR from another fork with the same branch and base as a landed create", async () => {
  const fork = { stdout: JSON.stringify([{ number: 9, url: "https://github.com/owner/repo/pull/9", baseRefName: "main", headRepositoryOwner: { login: "alice" }, isCrossRepository: true }]) };
  const { result } = await runWentWrong(fork);
  assert.notEqual(result.code, 0);
  assert.match(lastJson(result).error, /no open PR was found/);
  assert.match(lastJson(result).recovery, /view-pr\.mjs/);
});

test("create-pr rejects a read-back PR whose head owner differs from the --head owner: prefix", async () => {
  const fork = { stdout: JSON.stringify([{ number: 9, url: "https://github.com/owner/repo/pull/9", baseRefName: "main", headRepositoryOwner: { login: "alice" }, isCrossRepository: true }]) };
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-went-wrong-fork-"));
  const stdoutWrite = process.stdout.write;
  try {
    await initBareFixtureRepo(tempDir, { headFiles: [{ path: "src/code.mjs", content: "export const a = 1;\n" }] });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const { env } = await writeGhStub(tempDir, [WENT_WRONG_ENTRY]);
    process.stdout.write = () => true;
    await assert.rejects(createPrMain(WENT_WRONG_ARGS.map((a) => (a === "feature" ? "bob:feature" : a)), {
      cwd: tempDir,
      env,
      evaluateEarlySurface: async () => ({}),
      validatePrePrReview: async () => ({ ok: true }),
      runChild: async (cmd, args) => (args[1] === "list" ? { code: 0, stdout: fork.stdout, stderr: "" } : { code: 0, stdout: "", stderr: "" }),
    }), /no open PR was found/);
  } finally {
    process.stdout.write = stdoutWrite;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr makes no read-back list call for a gh failure without the GraphQL text and keeps its exit code", async () => {
  const { result, calls } = await runWentWrong(listed(7), { createEntry: { stdout: "", stderr: "a pull request already exists\n", exitCode: 1 } });
  assert.notEqual(result.code, 0);
  assert.equal(calls.filter(isCall("list")).length, 0);
});

// --- arg-building tests ---

test("buildCreatePrArgs injects --draft when absent", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--assignee", "@me"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--assignee", "@me", "--draft"],
    },
  );
});

test("buildCreatePrArgs defaults --assignee @me when no assignee is provided (#894)", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--base", "main", "--head", "feature"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--base", "main", "--head", "feature", "--assignee", "@me", "--draft"],
    },
  );
});

test("buildCreatePrArgs honors an explicit --assignee <login> and does not add a default", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--assignee", "octocat"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--assignee", "octocat", "--draft"],
    },
  );
});

test("buildCreatePrArgs honors --assignee=<login> form without adding a default", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--assignee=octocat"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--assignee=octocat", "--draft"],
    },
  );
});

test("buildCreatePrArgs honors the -a short assignee flag and does not inject a conflicting default (#894)", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "-a", "octocat"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "-a", "octocat", "--draft"],
    },
  );
});

test("buildCreatePrArgs avoids adding a duplicate --draft", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--draft", "--repo", "owner/repo", "--assignee", "@me"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--draft", "--repo", "owner/repo", "--assignee", "@me"],
    },
  );
});

test("buildCreatePrArgs rejects --ready before gh is invoked", () => {
  assert.throws(
    () => buildCreatePrArgs(["--repo", "owner/repo", "--ready"]),
    /rejects --ready.*scripts\/github\/ready-for-review\.mjs/i,
  );
});

test("buildCreatePrArgs appends --draft after a false-valued draft token", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--assignee", "@me", "--draft=false"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--assignee", "@me", "--draft=false", "--draft"],
    },
  );
});

test("buildCreatePrArgs re-appends --draft when a later token disables it", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--draft", "--repo", "owner/repo", "--assignee", "@me", "--draft=false"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--draft", "--repo", "owner/repo", "--assignee", "@me", "--draft=false", "--draft"],
    },
  );
});

test("buildCreatePrArgs treats --draft=true as already supplied", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--assignee", "@me", "--draft=true"]),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--assignee", "@me", "--draft=true"],
    },
  );
});

// --- #2062: base default from workflow.baseBranch ---

test("buildCreatePrArgs injects --base <baseDefault> when the caller gives no explicit base (#2062)", () => {
  assert.deepEqual(
    buildCreatePrArgs(["--repo", "owner/repo", "--assignee", "@me"], { baseDefault: "release-x" }),
    {
      help: false,
      ghArgs: ["pr", "create", "--repo", "owner/repo", "--assignee", "@me", "--base", "release-x", "--draft"],
    },
  );
});

test("buildCreatePrArgs honors an explicit --base and does not inject a second one (#2062)", () => {
  const { ghArgs } = buildCreatePrArgs(["--repo", "owner/repo", "--base", "caller-branch", "--assignee", "@me"], { baseDefault: "release-x" });
  // The caller value is preserved and --base appears exactly once.
  assert.equal(ghArgs.filter((t) => t === "--base").length, 1);
  assert.ok(ghArgs.includes("caller-branch"));
  assert.ok(!ghArgs.includes("release-x"));
});

test("buildCreatePrArgs honors an explicit --base=<b> inline form and does not inject a default (#2062)", () => {
  const { ghArgs } = buildCreatePrArgs(["--repo", "owner/repo", "--base=caller-branch", "--assignee", "@me"], { baseDefault: "release-x" });
  assert.equal(ghArgs.filter((t) => t.startsWith("--base")).length, 1);
  assert.ok(ghArgs.includes("--base=caller-branch"));
  assert.ok(!ghArgs.includes("release-x"));
});

test("buildCreatePrArgs honors the -B short base flag and does not inject a default (#2062)", () => {
  const { ghArgs } = buildCreatePrArgs(["--repo", "owner/repo", "-B", "caller-branch", "--assignee", "@me"], { baseDefault: "release-x" });
  assert.ok(!ghArgs.includes("--base"));
  assert.ok(!ghArgs.includes("release-x"));
  assert.ok(ghArgs.includes("-B"));
});

test("buildCreatePrArgs injects nothing when baseDefault is null / empty / whitespace (#2062)", () => {
  for (const baseDefault of [null, undefined, "", "   "]) {
    const { ghArgs } = buildCreatePrArgs(["--repo", "owner/repo", "--assignee", "@me"], { baseDefault });
    assert.ok(!ghArgs.includes("--base"), `no --base for baseDefault=${JSON.stringify(baseDefault)}`);
  }
});

async function writeDevloops(dir, yaml) {
  await writeFile(path.join(dir, ".devloops"), yaml, "utf8");
}

test("create-pr injects the configured workflow.baseBranch when --base is omitted, never defaulting to main (#2062)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-base-configured-"));
  try {
    await writeDevloops(tempDir, "version: 1\nworkflow:\n  baseBranch: release-x\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    // No --issue and no closing keyword -> the linked-PR probe never runs, so
    // the only gh call is the create itself.
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "no closing keyword here",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const ghCalls = await readGhCalls(ghLogPath);
    assert.equal(ghCalls.length, 1);
    assert.deepEqual(ghCalls[0].slice(ghCalls[0].indexOf("--base"), ghCalls[0].indexOf("--base") + 2), ["--base", "release-x"]);
    // The PR is NOT opened against the auto-detected default (main).
    assert.ok(!ghCalls[0].includes("main"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr with an explicit --base is forwarded unchanged and appears exactly once even with a configured baseBranch (#2062)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-base-explicit-"));
  try {
    await writeDevloops(tempDir, "version: 1\nworkflow:\n  baseBranch: release-x\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "caller-branch",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "no closing keyword here",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const ghCall = (await readGhCalls(ghLogPath))[0];
    assert.equal(ghCall.filter((t) => t === "--base").length, 1);
    assert.ok(ghCall.includes("caller-branch"));
    assert.ok(!ghCall.includes("release-x"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr with no configured baseBranch defaults to the resolveBaseBranch auto-detect fallback (#2062)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-base-unset-"));
  try {
    await writeDevloops(tempDir, "version: 1\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "no closing keyword here",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const expected = await resolveBaseDefault(tempDir);
    assert.ok(expected.length > 0);
    const ghCall = (await readGhCalls(ghLogPath))[0];
    const baseIdx = ghCall.indexOf("--base");
    assert.notEqual(baseIdx, -1);
    assert.equal(ghCall[baseIdx + 1], expected);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr normalizes a prefixed configured baseBranch to a bare branch name (#2062)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-base-prefixed-"));
  try {
    await writeDevloops(tempDir, "version: 1\nworkflow:\n  baseBranch: origin/release-x\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "no closing keyword here",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const ghCall = (await readGhCalls(ghLogPath))[0];
    const baseIdx = ghCall.indexOf("--base");
    assert.equal(ghCall[baseIdx + 1], "release-x");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr resolves workflow.baseBranch from the worktree root even when invoked from a subdirectory (#2062)", async () => {
  // The reviewer gap: config loaded cwd-relative silently misses
  // workflow.baseBranch when create-pr runs from a subdir of the worktree.
  // resolveBaseDefault now resolves the git top level for the config load.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-base-subdir-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tempDir });
    await writeDevloops(tempDir, "version: 1\nworkflow:\n  baseBranch: release-x\n");
    const subDir = path.join(tempDir, "packages", "core");
    await mkdir(subDir, { recursive: true });
    const { env, ghLogPath } = await writeGhStub(subDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "no closing keyword here",
    ], { env, cwd: subDir });
    assert.equal(result.code, 0, result.stderr);
    const ghCall = (await readGhCalls(ghLogPath))[0];
    const baseIdx = ghCall.indexOf("--base");
    assert.equal(ghCall[baseIdx + 1], "release-x");
    assert.ok(!ghCall.includes("main"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveBaseDefault resolves a bare branch for a missing config and refuses a malformed one (#2062)", async () => {
  // Missing config (bare temp dir) -> auto-detect fallback, non-empty bare name.
  const missingDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-base-missing-"));
  const malformedDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-base-malformed-"));
  try {
    await writeDevloops(malformedDir, "version: 1\nworkflow:\n  baseBranch: [not, a, string]\n:::garbage");
    const missing = await resolveBaseDefault(missingDir);
    assert.equal(typeof missing, "string");
    assert.ok(missing.length > 0);
    // resolveBaseBranch normalizes prefixes; a bare resolved value never carries origin/.
    assert.ok(!missing.startsWith("origin/"));
    await assert.rejects(resolveBaseDefault(malformedDir), { code: "config_load_failed" });
  } finally {
    await rm(missingDir, { recursive: true, force: true });
    await rm(malformedDir, { recursive: true, force: true });
  }
});

test("create-pr --help short-circuits before --issue validation (#1626)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-help-shortcircuit-"));
  try {
    const { env, counterPath } = await writeGhStub(tempDir, []);
    // --help with a valueless --issue must still print USAGE and exit 0,
    // not throw the --issue validation error.
    const result = await runNode(["--help", "--issue"], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 0, `expected exit 0, got ${result.code}. stderr: ${result.stderr}`);
    assert.match(result.stdout, /Canonical PR-creation wrapper around/i);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --help documents draft-only behavior, default self-assign, and --ready rejection", async () => {
  const result = await runNode(["--help"], { noRecord: true });

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Canonical PR-creation wrapper around `gh pr create`/i);
  assert.match(result.stdout, /injects exactly one `--draft` when absent/i);
  assert.match(result.stdout, /defaults `--assignee @me` when no assignee is given/i);
  assert.match(result.stdout, /self-assigned by default/i);
  assert.match(result.stdout, /honors an explicit `--assignee <login>`/i);
  // The help text must not overstate self-assignment as unconditional (it is the
  // default, but an explicit --assignee/-a is honored). (#894 / Copilot review)
  assert.doesNotMatch(result.stdout, /ALWAYS self-assigned/i);
  assert.match(result.stdout, /rejects `--ready` before invoking `gh`/i);
  assert.match(result.stdout, /Run `scripts\/github\/ready-for-review\.mjs` later to leave draft state/);
  assert.match(result.stdout, /preserves the underlying `gh pr create` stdout, stderr, and exit code/i);
  assert.match(result.stdout, /dev-loops-run --repo-root <checkout> scripts\/github\/create-pr\.mjs --repo owner\/repo/);
});

test("create-pr forwards args in order and preserves gh stdout on success", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-success-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      {
        stdout: "https://github.com/owner/repo/pull/17\n",
      },
    ]);

    const bodyPath = path.join(tempDir, "pr-body.md");
    await writeFile(bodyPath, conformantBody("Closes #349"), "utf8");

    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "issue-349-create-pr",
      "--title", "Add canonical wrapper",
      "--body-file", bodyPath,
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/17\n");
    const ghCalls = await readGhCalls(ghLogPath);
    assert.equal(ghCalls.length, 3);
    // The rendered body is appended as the last --body, which gh honors.
    assert.deepEqual(ghCalls[2], [
      "pr", "create",
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "issue-349-create-pr",
      "--title", "Add canonical wrapper",
      "--body", conformantBody("Closes #349"),
      "--draft",
      "--body", renderPrChecklistSections({ prBody: conformantBody("Closes #349"), issueBody: JSON.parse(issueViewPayload()).body }),
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr rejects --ready without invoking gh", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-ready-reject-"));

  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode(["--repo", "owner/repo", "--ready"], { env, cwd: tempDir, noRecord: true });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /rejects --ready/i);
    assert.equal(stderrPayload.hint, "run with --help for usage");
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr preserves gh stdout, stderr, and exit code on failure", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-gh-failure-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: "partial gh stdout\n",
        stderr: "gh create failed\n",
        exitCode: 3,
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--assignee", "@me"], { env, cwd: tempDir });

    assert.equal(result.code, 3);
    assert.equal(result.stdout, "partial gh stdout\n");
    assert.equal(result.stderr, "gh create failed\n");
    assert.deepEqual(await readGhCalls(ghLogPath), [[
      "pr", "create", "--repo", "owner/repo", "--assignee", "@me", "--base", await resolveBaseDefault(tempDir), "--draft", "--body", "",
    ]]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// --- #1629: linked-PR duplicate guard (FACADE-LINKED-PR-SINGLE-ARTIFACT) ---

test("create-pr refuses a closing keyword whose issue already has an open linked PR, naming the prior PR (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-linked-refuse-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlSingleLinkedPrPayload({ number: 90, url: "https://github.com/owner/repo/pull/90" }) },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
    ], { env });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /FACADE-LINKED-PR-SINGLE-ARTIFACT/);
    assert.match(stderrPayload.error, /already has an open linked PR #90/);
    // The create never reached gh: only the issue read and the one linked-PR probe ran.
    assert.equal((await readGhCalls(ghLogPath)).length, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --allow-replacement-pr <prior> matching the open linked PR lets the create through and records intent (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-replacement-allow-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlSingleLinkedPrPayload({ number: 90, url: "https://github.com/owner/repo/pull/90" }) },
      { stdout: "https://github.com/owner/repo/pull/91\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-replacement-pr", "90",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/91\n");
    assert.match(result.stderr, /replacing linked PR #90/);
    const ghCalls = await readGhCalls(ghLogPath);
    assert.equal(ghCalls.length, 3);
    // --allow-replacement-pr is consumed, never forwarded to gh.
    assert.equal(ghCalls.every((call) => call.includes("--allow-replacement-pr") === false), true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --allow-replacement-pr that does not match the open linked PR is still refused (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-replacement-mismatch-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlSingleLinkedPrPayload({ number: 90, url: "https://github.com/owner/repo/pull/90" }) },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-replacement-pr", "99",
    ], { env });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /FACADE-LINKED-PR-SINGLE-ARTIFACT/);
    assert.equal((await readGhCalls(ghLogPath)).length, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr rejects a non-integer --allow-replacement-pr value before invoking gh (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-replacement-invalid-"));
  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-replacement-pr", "abc",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /--allow-replacement-pr must be a positive integer/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr fails closed on ambiguity when the linked-PR probe has no --repo (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-no-repo-guard-"));
  try {
    // repo probe cannot run without --repo; the create must not reach gh.
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
    ], { env });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /needs --repo to read the issue/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr fails closed on ambiguity when --repo is empty/whitespace (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-empty-repo-guard-"));
  try {
    // An empty repo slug must be treated as missing, not sent to the network
    // probe and misreported as "API unavailable" (copilot review finding).
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
    ], { env });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /needs --repo to read the issue/);
    assert.doesNotMatch(stderrPayload.error, /API was unavailable/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a valueless bare --allow-replacement-pr token (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-replacement-bare-"));
  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-replacement-pr",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /--allow-replacement-pr requires a positive integer/);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr fails closed on ambiguity when the GitHub API is unavailable for the linked-PR probe (#1629)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-api-down-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: "", stderr: "gh: API down", exitCode: 1 },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
    ], { env });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /FACADE-LINKED-PR-SINGLE-ARTIFACT/);
    assert.match(stderrPayload.error, /API was unavailable/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a failed issue read with a recovery and makes no further gh call", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-read-down-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "", stderr: "gh: API down", exitCode: 1 }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
    ], { env });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /cannot read issue 85[\s\S]*Recovery: check `gh auth status`/u);
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a tracker-backed create without --repo, naming the recovery, before any gh call", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-no-repo-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    for (const repo of [[], ["--repo="]]) {
      const result = await runNode([
        ...repo, "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "Add feature",
        "--body", conformantBody("Refs #85 [slice: pack]"),
      ], { env });
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stderr).error, /needs --repo[\s\S]*--repo <owner\/name>/u);
    }
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// --- branch-derived closing-reference guard (no --issue) ---

test("create-pr refuses a body whose closing reference disagrees with the --head branch's issue (branch-derived, no --issue)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-branch-mismatch-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: graphqlNoLinkedPrPayload() }]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "dl/issue-2092-body-swap",
      "--title", "Add feature",
      "--body", "Closes #2071",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /CLOSING-REF-BRANCH-MISMATCH/);
    assert.match(stderrPayload.error, /#2071/);
    assert.match(stderrPayload.error, /#2092/);
    // The mismatch is refused before any gh call (linked-PR probe never runs).
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr accepts a correct-match body derived from the --head branch (no --issue)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-branch-match-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", conformantBody("Closes #2110"),
    ], { env });
    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr exempts an issue-less --head branch even when the body carries a closing reference", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-branch-issueless-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "feature/no-issue",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
    ], { env });
    assert.equal(result.code, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --allow-cross-issue waives the branch-derived mismatch for a deliberate cross-issue reference", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-branch-waiver-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-cross-issue",
    ], { env });
    assert.equal(result.code, 0);
    // The waiver flag is consumed by the wrapper and MUST NOT be forwarded to gh.
    const calls = await readGhCalls(ghLogPath);
    const createCall = calls.find((args) => args.includes("create"));
    assert.ok(createCall, "expected a gh pr create call");
    assert.ok(!createCall.includes("--allow-cross-issue"), "--allow-cross-issue must not be forwarded to gh");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --allow-cross-issue=false keeps the branch-derived mismatch guard on", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-xissue-false-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: graphqlNoLinkedPrPayload() }]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-cross-issue=false",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /CLOSING-REF-BRANCH-MISMATCH/);
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a space-form --allow-cross-issue value (boolean flag; fail closed rather than leak it to gh and wrongly enable the waiver)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-xissue-spaceform-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: graphqlNoLinkedPrPayload() }]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", conformantBody("Closes #85"),
      "--allow-cross-issue", "false",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /--allow-cross-issue is a boolean flag/);
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a body whose SECOND closing reference disagrees, even with a correct first (GitHub closes every one)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-multiref-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: graphqlNoLinkedPrPayload() }]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", "Closes #2110\n\nResolves #2071",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /CLOSING-REF-BRANCH-MISMATCH/);
    assert.match(stderrPayload.error, /#2071/);
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --allow-cross-issue does NOT waive the explicit --issue path (every reference must match the declared issue)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-waiver-noop-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: graphqlNoLinkedPrPayload() }]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--issue", "2110",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", "Closes #2110\n\nCloses #2071",
      "--allow-cross-issue",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /CLOSING-REF-BRANCH-MISMATCH/);
    assert.match(stderrPayload.error, /#2071/);
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --issue refuses a wrong SECOND closing reference even when the first matches --issue", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-issue-multiref-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: graphqlNoLinkedPrPayload() }]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--issue", "2110",
      "--base", "main",
      "--head", "issue-2110",
      "--title", "Add feature",
      "--body", "Closes #2110\n\nCloses #2071",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /CLOSING-REF-BRANCH-MISMATCH/);
    assert.match(stderrPayload.error, /#2071/);
    assert.equal((await readGhCalls(ghLogPath)).length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr warns and still creates the PR when the diff adds an issue-citing runtime comment (LOCAL-COMMENT-DISCIPLINE preflight)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-block-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "// see #2171 for context\nexport const x = 1;\n" },
      ],
    });
    const { env, ghLogPath } = await writeGhStub(tempDir, [{}]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "T",
      "--body", "no closing keyword",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /\[create-pr\] warning: comment discipline flagged before PR creation \(LOCAL-COMMENT-DISCIPLINE\)/);
    assert.match(result.stderr, /scripts\/sample\.mjs/);
    assert.match(result.stderr, /Recovery: run `dev-loops-run --repo-root <checkout> scripts\/loop\/emit-worker-work-order\.mjs --role developer --harness <claude\|pi\|codex> --repo <owner\/name> --pr <n> --instruction-file <path>` with a correction that names the flagged lines/);
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr preflight diffs the --head branch, not the cwd HEAD (LOCAL-COMMENT-DISCIPLINE)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-headref-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "// see #2171 for context\nexport const x = 1;\n" },
      ],
    });
    runGitFixture(tempDir, ["branch", "feature"]);
    runGitFixture(tempDir, ["checkout", "-q", "main"]);
    runGitFixture(tempDir, ["reset", "-q", "--hard", "origin/main"]);
    writeFeatureRecord(tempDir, "feature");
    const { env, ghLogPath } = await writeGhStub(tempDir, [{}]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword", "--lightweight",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: comment discipline flagged before PR creation \(LOCAL-COMMENT-DISCIPLINE\)/);
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr preflight diffs origin/<branch> for --head owner:feature when no local branch exists (LOCAL-COMMENT-DISCIPLINE)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-originhead-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "// see #2171 for context\nexport const x = 1;\n" },
      ],
    });
    runGitFixture(tempDir, ["update-ref", "refs/remotes/origin/feature", "HEAD"]);
    runGitFixture(tempDir, ["checkout", "-q", "main"]);
    runGitFixture(tempDir, ["reset", "-q", "--hard", "origin/main"]);
    writeFeatureRecord(tempDir, "origin/feature");
    const { env, ghLogPath } = await writeGhStub(tempDir, [{}]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "owner:feature",
      "--title", "T", "--body", "no closing keyword", "--lightweight",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: comment discipline flagged before PR creation \(LOCAL-COMMENT-DISCIPLINE\)/);
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr early-surface receives the --head ref", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-early-surface-head-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, { headFiles: [{ path: "notes.txt", content: "x\n" }] });
    runGitFixture(tempDir, ["branch", "feature"]);
    runGitFixture(tempDir, ["checkout", "-q", "main"]);
    runGitFixture(tempDir, ["reset", "-q", "--hard", "origin/main"]);
    const { env } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const calls = [];
    const stdoutWrite = process.stdout.write;
    process.stdout.write = () => true;
    try {
      await createPrMain([
        "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
        "--title", "T", "--body", "no closing keyword", "--lightweight",
      ], {
        cwd: tempDir,
        env,
        evaluateEarlySurface: async (args) => { calls.push(args); return {}; },
        validatePrePrReview: async () => ({ ok: true }),
        runChild: async () => ({ code: 0, stdout: "", stderr: "" }),
      });
    } finally {
      process.stdout.write = stdoutWrite;
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].head, "refs/heads/feature");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr preflight diffs the branch, not a same-named tag (LOCAL-COMMENT-DISCIPLINE)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-tag-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "// see #2171 for context\nexport const x = 1;\n" },
      ],
    });
    runGitFixture(tempDir, ["branch", "feature"]);
    runGitFixture(tempDir, ["update-ref", "refs/tags/feature", "origin/main"]);
    runGitFixture(tempDir, ["checkout", "-q", "main"]);
    runGitFixture(tempDir, ["reset", "-q", "--hard", "origin/main"]);
    writeFeatureRecord(tempDir, "refs/heads/feature");
    const { env, ghLogPath } = await writeGhStub(tempDir, [{}]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword", "--lightweight",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: comment discipline flagged before PR creation \(LOCAL-COMMENT-DISCIPLINE\)/);
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a tag-only --head with pre_pr_review_missing even when the tag commit has a record", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-tagonly-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, { headFiles: [{ path: "notes.txt", content: "x\n" }] });
    runGitFixture(tempDir, ["update-ref", "refs/tags/feature", "HEAD"]);
    writeFeatureRecord(tempDir, "refs/tags/feature");
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword", "--lightweight",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).code, "pre_pr_review_missing");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses head_unresolvable when --head only matches a tag (defensive fallback, validator stubbed)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-head-unresolvable-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, { headFiles: [{ path: "notes.txt", content: "x\n" }] });
    runGitFixture(tempDir, ["update-ref", "refs/tags/feature", "HEAD"]);
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    await assert.rejects(
      createPrMain([
        "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
        "--title", "T", "--body", "no closing keyword", "--lightweight",
      ], { cwd: tempDir, env, validatePrePrReview: async () => ({ ok: true }) }),
      (err) => err.code === "head_unresolvable" && /git fetch origin/u.test(err.message),
    );
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr admits a diff whose issue-citing comment carries the comment-discipline:allow escape marker", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-allow-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "// keep: load-bearing note comment-discipline:allow #2171\nexport const x = 1;\n" },
        { path: "changes/comment.md", content: "- Exercise comment discipline (#1)\n" },
      ],
    });
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "T",
      "--body", "no closing keyword",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr skips the LOCAL-COMMENT-DISCIPLINE preflight (only) when --base has no matching origin ref, still creating the PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-unresolvable-base-"));
  try {
    // A real git repo (not a non-git temp dir) whose only remote-tracking ref
    // is origin/main; --base names a branch with no origin/<base> ref at all,
    // so the preflight's resolvability check (not a blanket catch) is what
    // skips it — everything else about a resolvable base still fails closed.
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "// see #2171 for context\nexport const x = 1;\n" },
      ],
    });
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "no-such-remote-branch",
      "--head", "feature",
      "--title", "T",
      "--body", "no closing keyword",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// --- tracker-backed PR-body spec contract at CREATE time ---

// A non-conformant tracker-backed body warns at create; the ready flip is the fail-closed point (ADR 4129).
// An issue body without an AC/DoD matrix renders no checklists, so the PR body also lacks them.
const NO_MATRIX_ISSUE_BODY = "No matrix here.\n";
const bodyWarningStub = (issueBody) => [{ stdout: issueViewPayload(issueBody) },{ stdout: graphqlNoLinkedPrPayload() }, { stdout: "https://github.com/owner/repo/pull/1\n" }];
// `--issue` adds one label read of the issue before the create.
const withLabelRead = (stubs) => stubs.toSpliced(-1, 0, { stdout: `${JSON.stringify({ labels: [] })}\n` });

test("create-pr warns at create when a tracker-backed body omits the spec sections, with the same validate-pr-body-spec codes, and still creates the PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-fail-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, withLabelRead(bodyWarningStub(NO_MATRIX_ISSUE_BODY)));
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--issue", "77",
      // Tracker-backed (matching closing reference) but missing every
      // spec-of-record section the ready boundary requires.
      "--body", "Closes #77",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: tracker-backed PR body fails the PR-description contract \(validate-pr-body-spec/);
    assert.match(result.stderr, /missing_in_scope/);
    assert.match(result.stderr, /missing_acceptance_criteria/);
    assert.match(result.stderr, /missing_definition_of_done/);
    assert.match(result.stderr, /missing_explicit_non_goals/);
    assert.match(result.stderr, /Recovery: run `dev-loops-run --repo-root <checkout> cli\/index\.mjs pr edit --repo <owner\/name> --pr <n> --body-file <file>`/);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue", "api", "issue", "pr"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr warns at create for a keyword-only tracker-backed body (no --issue), same codes", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-keyword-only-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, bodyWarningStub(NO_MATRIX_ISSUE_BODY));
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      // Issue-less branch so the branch-derived closing-ref guard passes; the
      // body itself makes the PR tracker-backed via the closing keyword alone.
      "--head", "feature",
      "--title", "Add feature",
      "--body", "Closes #77",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: tracker-backed PR body fails the PR-description contract \(validate-pr-body-spec/);
    assert.match(result.stderr, /missing_in_scope/);
    assert.match(result.stderr, /missing_acceptance_criteria/);
    assert.match(result.stderr, /missing_definition_of_done/);
    assert.match(result.stderr, /missing_explicit_non_goals/);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue", "api", "pr"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr prints the changelog, comment-discipline and PR-body warnings in one run and still creates the PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-all-warnings-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [{ path: "scripts/sample.mjs", content: "// see #2171 for context\nexport const x = 1;\n" }],
    });
    const { env, ghLogPath } = await writeGhStub(tempDir, withLabelRead(bodyWarningStub()));
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "chore: x", "--issue", "77", "--body", "Closes #77",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, CHANGELOG_WARNING);
    assert.match(result.stderr, /\[create-pr\] warning: comment discipline flagged before PR creation \(LOCAL-COMMENT-DISCIPLINE\)/);
    assert.match(result.stderr, /\[create-pr\] warning: tracker-backed PR body fails the PR-description contract/);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue", "api", "issue", "pr"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr warns on a non-conformant body passed via the inline --body=<text> form (the = form must not bypass the check)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-inline-form-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, bodyWarningStub());
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      // Inline = form: gh honors it, so the body-derived guards must see it too.
      "--body=Closes #77",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: tracker-backed PR body fails the PR-description contract \(validate-pr-body-spec/);
    assert.match(result.stderr, /missing_in_scope/);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue", "api", "pr"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr warns on a non-conformant body passed via the inline --body-file=<path> form", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-inline-file-fail-"));
  try {
    const bodyPath = path.join(tempDir, "pr-body.md");
    await writeFile(bodyPath, "Closes #77", "utf8");
    const { env, ghLogPath } = await writeGhStub(tempDir, bodyWarningStub());
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      // Inline = form of --body-file: gh honors it, so the guard must too.
      `--body-file=${bodyPath}`,
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: tracker-backed PR body fails the PR-description contract \(validate-pr-body-spec/);
    assert.match(result.stderr, /missing_in_scope/);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue", "api", "pr"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr admits a conformant body passed via the inline --body-file=<path> form", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-inline-file-pass-"));
  try {
    const bodyPath = path.join(tempDir, "pr-body.md");
    await writeFile(bodyPath, conformantBody("Closes #77"), "utf8");
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      `--body-file=${bodyPath}`,
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await readGhCalls(ghLogPath)).length, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr admits a conformant body passed via the inline --body=<text> form", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-inline-pass-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      `--body=${conformantBody("Closes #77")}`,
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await readGhCalls(ghLogPath)).length, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr admits a conformant tracker-backed body through create unchanged", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-pass-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, withLabelRead([
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]));
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--issue", "77",
      "--body", conformantBody("Closes #77"),
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/1\n");
    // Read the issue, passed the spec check, ran the linked-PR probe, read the labels, then created.
    assert.equal((await readGhCalls(ghLogPath)).length, 4);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr never applies the spec check to an issue-less --lightweight PR (no closing reference)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-body-spec-lightweight-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--lightweight",
      // Issue-less: no closing reference and none of the tracker spec
      // sections. The create-time spec check must NOT block it.
      "--body", "A lightweight PR with no closing reference and no spec sections.",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    // No closing keyword -> no linked-PR probe; the create is the only gh call
    // (the isolated cwd has no configured board, so no enqueue gh call either).
    assert.equal((await readGhCalls(ghLogPath)).length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr fails closed when the resolvability probe errors for a reason other than an absent ref", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-comment-discipline-probe-fault-"));
  try {
    // A real git repo where origin/main resolves — we ARE in a work tree, so
    // this is NOT the non-git/absent-ref skip case the previous test covers.
    // `git rev-parse --verify --quiet <ref>^{commit}` normalizes every
    // revision-resolution failure (absent ref, malformed ref, even a
    // corrupted/unreadable object) to exit 1 by design (verified empirically
    // against git 2.50), so real git cannot produce the non-1 status this
    // test targets. To exercise the "any OTHER thrown error propagates"
    // branch honestly, this test shadows `git` on PATH with a stub (same
    // technique as writeGhStub) that answers the preflight's exact two-call
    // probe sequence — `rev-parse --is-inside-work-tree` (true, matching this
    // real repo) then `rev-parse --verify --quiet origin/<base>^{commit}`
    // (exit 13, simulating a repo-level fault distinct from status-1
    // "absent") — and delegates every other call to real git, so the pre-PR
    // record check still resolves the head and the refusal asserted below can
    // only come from the probe.
    await initSizeBudgetFixtureRepo(tempDir, {
      headFiles: [
        { path: "scripts/sample.mjs", content: "export const x = 1;\n" },
      ],
    });
    const gitStubDir = path.join(tempDir, "git-stub");
    await mkdir(gitStubDir, { recursive: true });
    const gitStubPath = path.join(gitStubDir, "git");
    await writeFile(gitStubPath, [
      "#!/usr/bin/env bun",
      'const argv = process.argv.slice(2);',
      'if (argv[0] === "fetch") process.exit(0);',
      'if (argv[0] === "rev-parse" && argv[1] === "--is-inside-work-tree") {',
      '  process.stdout.write("true\\n");',
      "  process.exit(0);",
      "}",
      // Only the base-ref probe faults; the pre-PR record check resolves the real head first.
      'if (argv[0] === "rev-parse" && argv[1] === "--verify" && argv.at(-1).startsWith("origin/")) {',
      "  process.exit(13);",
      "}",
      `const real = require("node:child_process").spawnSync(${JSON.stringify(execFileSync("which", ["git"], { encoding: "utf8" }).trim())}, argv, { stdio: "inherit" });`,
      "process.exit(real.status ?? 1);",
      "",
    ].join("\n"), "utf8");
    await chmod(gitStubPath, 0o755);
    const { env: ghEnv, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const env = { ...ghEnv, PATH: [gitStubDir, ghEnv.PATH].join(path.delimiter) };
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "malformed-base",
      "--head", "feature",
      "--title", "T",
      "--body", "no closing keyword",
    ], { env, cwd: tempDir });
    assert.notEqual(result.code, 0);
    // The rethrown probe error names the exit-13 git probe, not a body or gh refusal.
    assert.match(result.stderr, /rev-parse --verify --quiet origin\/malformed-base/);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses any adr-tripwire:allow line in the body before invoking gh and names the decision record and the operator's GitHub UI edit", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-"));
  try {
    const { env, counterPath, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--assignee", "@me",
      "--base", "main",
      "--head", "feature",
      "--title", "Add feature",
      "--body", "Body\n\nadr-tripwire:allow contract doc edit\n",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    const stderrPayload = JSON.parse(result.stderr);
    assert.match(stderrPayload.error, /ADR-TRIPWIRE-STANDING-WAIVER/);
    assert.match(stderrPayload.error, /decision record.*GitHub UI/s);
    assert.equal((await readFile(counterPath, "utf8")).trim(), "0");
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const [label, bodyArgs, useFile] of [
  ["-b (space form)", ["-b", "x\nadr-tripwire:allow because\n"], false],
  ["-b= (inline form)", ["-b=x\nadr-tripwire:allow because\n"], false],
  ["-b= (inline form, marker on line 1)", ["-b=adr-tripwire:allow because"], false],
  ["-F (body file)", ["-F"], true],
  ["-b attached form", ["-bx\nadr-tripwire:allow because\n"], false],
  ["a -db shorthand bundle", ["-db", "x\nadr-tripwire:allow because\n"], false],
  ["a -dF shorthand bundle", ["-dF"], true],
]) {
  test(`create-pr refuses an adr-tripwire:allow line passed via ${label}`, async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-short-"));
    try {
      const { env, ghLogPath } = await writeGhStub(tempDir, []);
      const args = [...bodyArgs];
      if (useFile) {
        const file = path.join(tempDir, "body.md");
        await writeFile(file, "x\nadr-tripwire:allow because\n");
        args.push(file);
      }
      const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "t", ...args], { env, cwd: tempDir, noRecord: true });
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stderr).error, /ADR-TRIPWIRE-STANDING-WAIVER/);
      assert.deepEqual(await readGhCalls(ghLogPath), []);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

test("create-pr refuses --fill and --template (body sourced outside the wrapper)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-fill-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    for (const flag of ["--fill", "-f", "--fill-verbose", "--fill-first", "--template", "-T", "--recover", "--editor", "-e", "--web", "-w"]) {
      const extra = /fill|^-[few]$|editor|web/.test(flag) ? [flag] : [flag, "t.md"];
      const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "t", ...extra], { env, cwd: tempDir, noRecord: true });
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stderr).error, /ADR-TRIPWIRE-STANDING-WAIVER/);
    }
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses --recover even with --body (the saved body is never checked)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-recover-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "t", "--body", "Closes 7", "--recover", "r.json"], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /ADR-TRIPWIRE-STANDING-WAIVER.*--recover/);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses --template and -T even with --body (gh cannot combine them)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-template-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    for (const flag of ["--template", "-T"]) {
      const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "t", "--body", "notes", flag, "t.md"], { env, cwd: tempDir, noRecord: true });
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stderr).error, /ADR-TRIPWIRE-STANDING-WAIVER.*--template/);
    }
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses --body together with --body-file", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-both-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    const file = path.join(tempDir, "w.md");
    await writeFile(file, "adr-tripwire:allow because\n");
    const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "t", "--body", "Closes 7", "--body-file", file], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /mutually exclusive/);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr reads the real --body-file when a flag value starts with -b or -F", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-misread-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    const file = path.join(tempDir, "body.md");
    await writeFile(file, "x\nadr-tripwire:allow because\n");
    const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "-bump deps", "--body-file", file], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /ADR-TRIPWIRE-STANDING-WAIVER/);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #2463: every --body-file/-F spelling is rewritten to one inline --body <text>.
for (const [label, flagArgs] of [
  ["--body-file=<path>", (p) => [`--body-file=${p}`]],
  ["attached -F<path>", (p) => [`-F${p}`]],
  ["bundled -dF <path>", (p) => ["-dF", p]],
]) {
  test(`create-pr rewrites ${label} to one inline --body with the file text (#2463)`, async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-inline-body-"));
    try {
      const bodyPath = path.join(tempDir, "pr-body.md");
      const text = conformantBody("Closes #349");
      await writeFile(bodyPath, text, "utf8");
      const { env, ghLogPath } = await writeGhStub(tempDir, [
        { stdout: issueViewPayload() },
        { stdout: graphqlNoLinkedPrPayload() },
        { stdout: "https://github.com/owner/repo/pull/17\n" },
      ]);

      const result = await runNode([
        "--repo", "owner/repo", "--assignee", "@me", "--base", "main",
        "--head", "issue-349-create-pr", "--title", "Add canonical wrapper",
        ...flagArgs(bodyPath),
      ], { env });

      assert.equal(result.code, 0, result.stderr);
      // Calls: the issue read, the linked-PR probe, the create. The last --body is the rendered body.
      const ghArgs = (await readGhCalls(ghLogPath))[2];
      const sent = ghArgs[ghArgs.lastIndexOf("--body") + 1];
      assert.equal(sent, renderPrChecklistSections({ prBody: text, issueBody: JSON.parse(issueViewPayload()).body }));
      assert.match(sent, /## Acceptance criteria\n\n- \[ \] it works\n/u);
      for (const bad of ["--body-file", "-F"]) assert.ok(!ghArgs.includes(bad), bad);
      assert.ok(!ghArgs.some((a) => a.includes(bodyPath) || a.startsWith("--body-file")), "no path token");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

test("create-pr refuses --editor and --web even with an explicit --body", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-waiver-editor-body-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, []);
    for (const flag of ["--editor", "-e", "--web", "-w"]) {
      const result = await runNode(["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "t", "--body", "Closes 7", flag], { env, cwd: tempDir, noRecord: true });
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stderr).error, /ADR-TRIPWIRE-STANDING-WAIVER/);
    }
    assert.deepEqual(await readGhCalls(ghLogPath), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ADR-TRIPWIRE-EARLY-SURFACE: creation succeeds and reports advisory outcomes.
async function createPrEarlySurface(headFiles) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-early-surface-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, { headFiles: [...headFiles, { path: "changes/surface.md", content: "- Exercise early surface checks (#1)\n" }] });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const { env } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const line = result.stdout.split("\n").find((l) => l.startsWith("{\"adrTripwire\""));
    return JSON.parse(line);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("create-pr reports adrTripwire block with both remedies and still creates the PR", async () => {
  const { adrTripwire, sizeBudget } = await createPrEarlySurface([
    { path: "packages/core/src/config/extension-defaults.yaml", content: "version: 1\n" },
  ]);
  assert.equal(adrTripwire.outcome, "block");
  assert.equal(adrTripwire.remedies.length, 2);
  assert.match(adrTripwire.remedies.join("\n"), /docs\/decisions\/NNNN-\*\.md/u);
  assert.match(adrTripwire.remedies.join("\n"), /adr-tripwire:allow/u);
  assert.equal(sizeBudget.outcome, "pass");
});

test("create-pr reports a sizeBudget escalate for a 450-LOC diff and still creates the PR", async () => {
  const { adrTripwire, sizeBudget } = await createPrEarlySurface([
    { path: "scripts/big.mjs", content: repeatedLinesContent(450) },
  ]);
  assert.equal(adrTripwire.outcome, "pass");
  assert.equal(sizeBudget.outcome, "escalate");
  assert.equal(sizeBudget.wholeLogicLoc, 450);
});

// PRE-PR-SIZE-CHECK: no size value refuses `pr create`. Each case
// builds a 300-LOC branch and moves only the .devloops waiverLoc.
async function createPrAtWaiverLoc(waiverLoc, { branchLines = 300, harnessEnv = {} } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-size-split-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      devloopsYaml: waiverLoc === null ? null : `version: 1\ngates:\n  size:\n    tiers:\n      default:\n        softLoc: 100\n        waiverLoc: ${waiverLoc}\n`,
      headFiles: [{ path: "scripts/big.mjs", content: repeatedLinesContent(branchLines) }, { path: "changes/size.md", content: "- Exercise size checks (#1)\n" }],
    });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword",
    ], { env: { ...env, ...harnessEnv }, cwd: tempDir });
    return { result, ghCalls: await readGhCalls(ghLogPath) };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("create-pr creates at, above and below the resolved waiverLoc: no size value refuses it", async () => {
  // Claude Code (CLAUDECODE) and the neutral run-id (DEVLOOPS_RUN_ID, as Pi injects) rows: creation does not branch by harness.
  for (const [waiverLoc, harnessEnv] of [[300, {}], [250, {}], [300, { CLAUDECODE: "1" }], [300, { DEVLOOPS_RUN_ID: "run-1" }], [301, {}], [1500, {}], [null, {}]]) {
    const { result, ghCalls } = await createPrAtWaiverLoc(waiverLoc, { harnessEnv });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stderr.includes("size_split_required_before_pr"));
    assert.equal(ghCalls.length, 1);
  }
});

test("create-pr prints the sizeBudget line with an escalate outcome and proceeds for a branch above waiverLoc", async () => {
  const { result, ghCalls } = await createPrAtWaiverLoc(250);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(ghCalls.length, 1);
  const line = result.stdout.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((parsed) => parsed?.sizeBudget);
  assert.equal(line.sizeBudget.outcome, "escalate");
});

test("create-pr refuses with pre_pr_review_missing when --head does not resolve to a commit", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-early-surface-nohead-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, { headFiles: [{ path: "notes.txt", content: "x\n" }] });
    const { env } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "no-such-branch",
      "--title", "T", "--body", "no closing keyword",
    ], { env, cwd: tempDir, noRecord: true });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /pre_pr_review_missing: cannot resolve the branch head no-such-branch/u);
    assert.match(JSON.parse(result.stderr).error, /PRE-PR-BEFORE-FIRST-PUSH/u);
    assert.match(JSON.parse(result.stderr).error, /git fetch origin/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function runLightweightWithFeatureBranch({ record }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-lightweight-record-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, { headFiles: [{ path: "notes.txt", content: "x\n" }] });
    runGitFixture(tempDir, ["branch", "feature"]);
    if (record === "feature") writeFeatureRecord(tempDir, "feature");
    if (record === "other") {
      runGitFixture(tempDir, ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "later"]);
      writeFeatureRecord(tempDir, "main");
    }
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword", "--lightweight",
    ], { env, cwd: tempDir, noRecord: true });
    return { result, calls: await readGhCalls(ghLogPath) };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("create-pr --lightweight refuses with pre_pr_review_missing naming the writer when no record exists", async () => {
  const { result, calls } = await runLightweightWithFeatureBranch({ record: "none" });
  assert.equal(result.code, 1);
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.code, "pre_pr_review_missing");
  assert.match(payload.error, /loop pre-pr-review/u);
  assert.deepEqual(calls, []);
});

test("create-pr --lightweight creates when a record covers the head", async () => {
  const { result, calls } = await runLightweightWithFeatureBranch({ record: "feature" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["pr", "create"]);
});

test("create-pr --lightweight refuses when the only record is for a different head", async () => {
  const { result, calls } = await runLightweightWithFeatureBranch({ record: "other" });
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).code, "pre_pr_review_missing");
  assert.deepEqual(calls, []);
});

// ADR 0293: --spike-file opens an oversize spike draft, stamps the no-merge marker, keeps the size line advisory.
test("create-pr --spike-file opens above waiverLoc, stamps the marker and prints the advisory size line", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-spike-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      devloopsYaml: "version: 1\ngates:\n  size:\n    tiers:\n      default:\n        softLoc: 100\n        waiverLoc: 250\n",
      headFiles: [{ path: "scripts/big.mjs", content: repeatedLinesContent(300) }, { path: "changes/size.md", content: "- Exercise size checks (#1)\n" }],
    });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const findings = path.join(tempDir, "spike.md");
    await writeFile(findings, "## Question\nq\n\n## Approach\na\n\n## Findings\nf\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "no closing keyword", "--spike-file", findings,
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const calls = await readGhCalls(ghLogPath);
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0]), /dev-loops:spike-pr no-merge/u);
    assert.equal(JSON.stringify(calls[0]).split("dev-loops:spike-pr no-merge").length - 1, 1);
    assert.ok(!JSON.stringify(calls[0]).includes("--spike-file"));
    const line = JSON.parse(result.stdout.split("\n").find((l) => l.startsWith("{\"adrTripwire\"")));
    assert.equal(line.sizeBudget.wholeLogicLoc, 300);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --spike-file on a tracker-backed body renders the sections and still ends with the marker once", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-spike-render-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      devloopsYaml: "version: 1\ngates:\n  size:\n    tiers:\n      default:\n        softLoc: 100\n        waiverLoc: 250\n",
      headFiles: [{ path: "scripts/big.mjs", content: repeatedLinesContent(300) }, { path: "changes/size.md", content: "- Exercise size checks (#1)\n" }],
    });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const findings = path.join(tempDir, "spike.md");
    await writeFile(findings, "## Question\nq\n\n## Approach\na\n\n## Findings\nf\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload() },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", conformantBody("Closes #349"), "--spike-file", findings,
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const args = (await readGhCalls(ghLogPath))[2];
    const body = args[args.lastIndexOf("--body") + 1];
    assert.match(body, /## Acceptance criteria\n\n- \[ \] it works\n/u);
    assert.ok(body.trimEnd().endsWith("<!-- dev-loops:spike-pr no-merge -->"));
    assert.equal(body.split("dev-loops:spike-pr no-merge").length - 1, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --spike-file with --body-file keeps the file content and ends with the marker", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-spike-bf-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      devloopsYaml: "version: 1\ngates:\n  size:\n    tiers:\n      default:\n        softLoc: 100\n        waiverLoc: 250\n",
      headFiles: [{ path: "scripts/big.mjs", content: repeatedLinesContent(300) }, { path: "changes/size.md", content: "- Exercise size checks (#1)\n" }],
    });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const findings = path.join(tempDir, "spike.md");
    await writeFile(findings, "## Question\nq\n\n## Approach\na\n\n## Findings\nf\n");
    const bodyPath = path.join(tempDir, "body.md");
    await writeFile(bodyPath, "file body text");
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body-file", bodyPath, "--spike-file", findings,
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const calls = await readGhCalls(ghLogPath);
    const args = calls[0];
    const body = args[args.lastIndexOf("--body") + 1];
    assert.ok(body.startsWith("file body text"));
    assert.ok(body.trimEnd().endsWith("<!-- dev-loops:spike-pr no-merge -->"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --spike-file refuses an unreadable findings file", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-spike-bad-"));
  try {
    const { env } = await writeGhStub(tempDir, []);
    const result = await runNode(["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "T", "--body", "b", "--spike-file", path.join(tempDir, "missing.md")], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--spike-file requires/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --spike-file refuses an existing findings file without the exploration sections", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-spike-nosec-"));
  try {
    const { env } = await writeGhStub(tempDir, []);
    const findings = path.join(tempDir, "spike.md");
    await writeFile(findings, "## Question\nq\n");
    const result = await runNode(["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "T", "--body", "b", "--spike-file", findings], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--spike-file requires/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr --spike-file keeps exactly one marker when the input body already carries it", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-spike-dup-"));
  try {
    await initSizeBudgetFixtureRepo(tempDir, {
      devloopsYaml: "version: 1\ngates:\n  size:\n    tiers:\n      default:\n        softLoc: 100\n        waiverLoc: 250\n",
      headFiles: [{ path: "scripts/big.mjs", content: repeatedLinesContent(300) }, { path: "changes/size.md", content: "- Exercise size checks (#1)\n" }],
    });
    execFileSync("git", ["branch", "feature"], { cwd: tempDir });
    const findings = path.join(tempDir, "spike.md");
    await writeFile(findings, "## Question\nq\n\n## Approach\na\n\n## Findings\nf\n");
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([
      "--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature",
      "--title", "T", "--body", "spike body\n\n<!-- dev-loops:spike-pr no-merge -->\n", "--spike-file", findings,
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const calls = await readGhCalls(ghLogPath);
    const args = calls[0];
    const body = args[args.lastIndexOf("--body") + 1];
    assert.equal(body.split("<!-- dev-loops:spike-pr no-merge -->").length - 1, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr without --spike-file refuses a body carrying the bare marker line", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-marker-nospike-"));
  try {
    const { env } = await writeGhStub(tempDir, []);
    const result = await runNode(["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "T", "--body", "b\n<!-- dev-loops:spike-pr no-merge -->\n"], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /spike no-merge marker/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

const SLICE_ISSUE_BODY = [
  "## AC / DoD matrix", "",
  "| Slice | Acceptance criterion | Completion evidence |",
  "|---|---|---|",
  "| pack | the pack slice packs the units | a pack test proves the units |",
  "| judge | the judge slice drops the track | a judge test proves the drop |",
  "|  | each slice PR carries its source and tests | the slice PR diff shows source and tests |",
  "",
  "Merge conditions, outside the checklist: draft_gate and pre_approval_gate pass on each slice PR's final head.",
  "",
].join("\n");
const bareBody = (refLine) => `${refLine}\n\n## Objective\n\nShip.\n\n## In scope\n\n- the change\n\n## Non-goals\n\n- unrelated work\n`;
const sliceCreateArgs = (body) => ["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "Add feature", "--body", body];

test("create-pr renders the matrix sections into a closing PR body that lacks them", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-render-closing-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload("## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| it works | tests pass |\n") },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const body = bareBody("Closes #77");
    const result = await runNode(sliceCreateArgs(body), { env });
    assert.equal(result.code, 0, result.stderr);
    const create = (await readGhCalls(ghLogPath))[2];
    assert.equal(create[create.lastIndexOf("--body") + 1], renderPrChecklistSections({ prBody: body, issueBody: JSON.parse(issueViewPayload()).body }));
    assert.match(create[create.lastIndexOf("--body") + 1], /## Definition of done\n\n- \[ \] tests pass\n/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr renders the rows of a closing slice PR, the whole-issue rows and the Merge conditions line", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-render-slice-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload(SLICE_ISSUE_BODY) },
      { stdout: "https://github.com/owner/repo/pull/1\n" },
    ]);
    const result = await runNode(sliceCreateArgs(bareBody("Closes #77 [slice: pack]")), { env });
    assert.equal(result.code, 0, result.stderr);
    const create = (await readGhCalls(ghLogPath))[1];
    const sent = create[create.lastIndexOf("--body") + 1];
    assert.match(sent, /## Acceptance criteria\n\n- \[ \] the pack slice packs the units\n- \[ \] each slice PR carries its source and tests\n/u);
    assert.doesNotMatch(sent, /judge slice/u);
    assert.match(sent, /\nMerge conditions, outside the checklist: draft_gate and pre_approval_gate pass on each slice PR's final head\.\n/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a Refs slice PR that no Slice cell names before any write, naming the recovery", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-render-refused-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: issueViewPayload(SLICE_ISSUE_BODY) }]);
    const result = await runNode(sliceCreateArgs(bareBody("Refs #77 [slice: nobody]")), { env });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /Recovery: add or fix the Slice cell with `issue edit`, or fix the `\[slice: <id>\]` line in the --body-file and rerun `pr create`/u);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue"], "no gh pr create call");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr refuses a rendered body whose issue matrix cell closes another issue, with no gh pr create call", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-render-closing-ref-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: issueViewPayload("## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| the change fixes #4321 | a test pins it |\n") },
    ]);
    const result = await runNode([...sliceCreateArgs(bareBody("Closes #77")), "--issue", "77"], { env });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /CLOSING-REF-BRANCH-MISMATCH: the body closes #4321/u);
    assert.deepEqual((await readGhCalls(ghLogPath)).map((call) => call[0]), ["issue"], "no gh pr create call");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("hasSpikePrMarker is live only as the last non-empty line, exactly equal", () => {
  const m = "<!-- dev-loops:spike-pr no-merge -->";
  assert.equal(hasSpikePrMarker(m), true);
  assert.equal(hasSpikePrMarker(`body\n\n${m}\n\n`), true);
  assert.equal(hasSpikePrMarker(`body\r\n${m}\r\n`), true);
  assert.equal(hasSpikePrMarker(`body\n${m}\ntrailing`), false);
  assert.equal(hasSpikePrMarker(`\`\`\`\n${m}\n\`\`\``), false);
  assert.equal(hasSpikePrMarker(`- ~~~\n${m}\n~~~\nmore`), false);
  assert.equal(hasSpikePrMarker(`  ${m}`), false);
  assert.equal(hasSpikePrMarker(`text ${m}`), false);
});

for (const [name, line, recoverable] of [
  ["a denied FETCH_HEAD", "error: cannot open '/r/.git/worktrees/wt/FETCH_HEAD': Operation not permitted", true],
  ["a network error", "fatal: unable to access 'https://example.test/r.git/': Could not resolve host", false],
]) {
  test(`create-pr base fetch ${recoverable ? "adds the operator recovery for" : "adds no recovery for"} ${name} under a non-English caller locale`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "create-pr-denied-"));
    try {
      runGitFixture(cwd, ["init", "-q"]);
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      // The fetch prints the English text under the C locale only, as a translated git would not.
      await writeFile(path.join(cwd, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then\n  if [ "$LC_ALL" = C ] && [ "$LANGUAGE" = C ]; then cat >&2 <<'EOF'\n${line}\nEOF\n  else echo 'Vorgang nicht zulassig' >&2\n  fi\n  exit 1\nfi\nexec '${realGit}' "$@"\n`);
      await chmod(path.join(cwd, "git"), 0o755);
      const env = { ...process.env, LC_ALL: "de_DE.UTF-8", LANGUAGE: "de", PATH: `${cwd}${path.delimiter}${process.env.PATH}` };
      await assert.rejects(createPrMain(["--base", "main", "--title", "fix(local): x", "--body", "notes"], { cwd, env, validatePrePrReview: async () => ({ ok: true }) }), (error) => {
        assert.equal(error.code, "base_fetch_failed_before_pr");
        assert.ok(error.message.includes(line));
        const printed = JSON.parse(formatCliError(error));
        assert.equal(Object.hasOwn(printed, "recovery"), recoverable);
        if (recoverable) assert.match(printed.recovery, /^operator: .*writable_roots/u);
        return true;
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

for (const [name, args, given] of [
  ["an unknown option", ["--no-such-option"], "--no-such-option"],
  ["a misspelled option", ["--titel", "t"], "--titel"],
  ["a positional argument", ["extra"], "extra"],
  ["an inline help value", ["--help=true"], "--help=true"],
  ["the output filter it does not have", ["--jq", ".url"], "--jq"],
]) {
  test(`create-pr refuses ${name} with exit 2 before any GitHub call`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "create-option-refused-"));
    try {
      const { env, ghLogPath } = await writeGhStub(dir, []);
      const result = await runNode(["--repo", "owner/repo", "--base", "main", "--body", "notes", ...args], { env, cwd: dir, noRecord: true });
      assert.equal(result.code, 2, result.stderr);
      assert.equal(result.stdout, "");
      const refusal = JSON.parse(result.stderr);
      assert.ok(refusal.error.startsWith(`Unknown argument: ${given} (supported options: --`), refusal.error);
      assert.match(refusal.error, /--title, .*--no-maintainer-edit, .*--spike-file, .*--help\)$/u);
      assert.equal(refusal.recovery, `Rerun without ${given} and any value given with it; run the script with --help to list the accepted flags.`);
      assert.deepEqual(await readGhCalls(ghLogPath), []);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

// The value of a string option never counts as a flag, so each create below stays a draft with the default base and assignee.
for (const flag of ["--draft", "--ready", "--assignee", "--help", "-h", "--base", "--lightweight", "--allow-cross-issue", "--allow-empty-body", "--issue", "--spike-file", "--allow-replacement-pr", "--recover"]) {
  test(`create-pr forwards ${flag} as the value of --title`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "create-flag-value-"));
    try {
      const { env, ghLogPath } = await writeGhStub(dir, [{}]);
      const result = await runNode(["--repo", "owner/repo", "--body", "notes", "--title", flag], { env, cwd: dir });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await readGhCalls(ghLogPath), [[
        "pr", "create", "--repo", "owner/repo", "--body", "notes", "--title", flag,
        "--base", await resolveBaseDefault(dir), "--assignee", "@me", "--draft",
      ]]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("create-pr refuses a string option without a value with exit 1 before any GitHub call", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "create-missing-value-"));
  try {
    const { env, ghLogPath } = await writeGhStub(dir, []);
    const result = await runNode(["--repo", "owner/repo", "--body", "notes", "--assignee", "@me", "--title"], { env, cwd: dir, noRecord: true });
    assert.equal(result.code, 1, result.stderr);
    assert.match(JSON.parse(result.stderr).error, /--title requires a value/u);
    assert.deepEqual(await readGhCalls(ghLogPath), []);
    assert.throws(() => buildCreatePrArgs(["--title"]), /--title requires a value/u);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// One row for each supported option of `pr create`: what reaches the fake GitHub as the create call.
const CREATE_URL = { stdout: "https://github.com/owner/repo/pull/17\n" };
for (const [option, args, extra = {}] of [
  ["--title", ["--title", "t"]],
  ["-t", ["-t", "t"]],
  ["--body", ["--body", "notes"], { body: null }],
  ["-b", ["-b", "notes"], { body: null }],
  ["--body-file", (dir) => ["--body-file", path.join(dir, "b.md")], { body: null, forwarded: ["--body", "from a file"] }],
  ["-F", (dir) => ["-F", path.join(dir, "b.md")], { body: null, forwarded: ["--body", "from a file"] }],
  ["--base", ["--base", "main"], { base: null }],
  ["-B", ["-B", "main"], { base: null }],
  ["--head", ["--head", "main"]],
  ["-H", ["-H", "main"]],
  ["--repo", ["--repo", "owner/repo"]],
  ["-R", ["-R", "owner/repo"]],
  ["--assignee", ["--assignee", "octocat"], { assignee: false }],
  ["-a", ["-a", "octocat"], { assignee: false }],
  ["--label", ["--label", "bug"]],
  ["-l", ["-l", "bug"]],
  ["--milestone", ["--milestone", "m1"]],
  ["-m", ["-m", "m1"]],
  ["--project", ["--project", "p1"]],
  ["-p", ["-p", "p1"]],
  ["--reviewer", ["--reviewer", "octocat"]],
  ["-r", ["-r", "octocat"]],
  ["--draft", ["--draft"], { draft: false }],
  ["-d", ["-d"]],
  ["--fill", ["--fill"]],
  ["-f", ["-f"]],
  ["--fill-verbose", ["--fill-verbose"]],
  ["--fill-first", ["--fill-first"]],
  ["--no-maintainer-edit", ["--no-maintainer-edit"]],
  ["--dry-run", ["--dry-run"]],
  // The rendered body is appended as the last --body.
  ["--issue", ["--repo", "owner/repo", "--issue", "123"], {
    body: conformantBody("Closes #123"),
    stubs: [{ stdout: issueViewPayload() }, { stdout: graphqlNoLinkedPrPayload() }, { stdout: '{"labels":[]}\n' }, CREATE_URL],
    forwarded: ["--repo", "owner/repo"], rendered: true,
  }],
  // Every accepted repository form is read on the tracker-backed path.
  ...[["-R", "owner/repo"], ["--repo=owner/repo"]].map((repo) => [`--issue with ${repo.join(" ")}`, [...repo, "--issue", "123"], {
    body: conformantBody("Closes #123"),
    stubs: [{ stdout: issueViewPayload() }, { stdout: graphqlNoLinkedPrPayload() }, { stdout: '{"labels":[]}\n' }, CREATE_URL],
    forwarded: repo, rendered: true,
  }]),
  ["--lightweight", ["--lightweight"], { forwarded: [] }],
  ["--allow-empty-body", ["--allow-empty-body", "--body", "null"], { body: null, forwarded: ["--body", "null"] }],
  ["--allow-cross-issue", ["--allow-cross-issue"], { forwarded: [] }],
  ["--allow-replacement-pr", ["--allow-replacement-pr", "5"], { forwarded: [] }],
  ["--spike-file", (dir) => ["--spike-file", path.join(dir, "spike.md")], { forwarded: [], marker: true }],
]) {
  test(`create-pr creates a draft pull request with the supported option ${option}`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "create-option-"));
    try {
      await initBareFixtureRepo(dir, {});
      await writeFile(path.join(dir, "b.md"), "from a file");
      await writeFile(path.join(dir, "spike.md"), "## Question\nq\n\n## Approach\na\n\n## Findings\nf\n");
      const { env, ghLogPath } = await writeGhStub(dir, extra.stubs ?? [CREATE_URL]);
      const given = typeof args === "function" ? args(dir) : args;
      const body = extra.body === undefined ? "notes" : extra.body;
      const prefix = [...(extra.base === null ? [] : ["--base", "main"]), ...(body === null ? [] : ["--body", body])];
      const code = await createPrMain([...prefix, ...given], { cwd: dir, env, validatePrePrReview: async () => ({ ok: true }), evaluateEarlySurface: async () => ({}) });
      assert.equal(code, 0);
      const created = (await readGhCalls(ghLogPath)).at(-1);
      const sent = [
        "pr", "create", ...prefix, ...(extra.forwarded ?? given),
        ...(extra.assignee === false ? [] : ["--assignee", "@me"]), ...(extra.draft === false ? [] : ["--draft"]),
      ];
      assert.deepEqual(created.slice(0, sent.length), sent);
      const appended = created.slice(sent.length);
      if (extra.marker) assert.ok(hasSpikePrMarker(appended.at(-1)));
      else if (extra.rendered) assert.equal(appended[0], "--body");
      else assert.deepEqual(appended, []);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
