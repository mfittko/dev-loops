// One table of path names through each reader of the gate diff file list and of the diff text.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { analyzeDiff, analyzeT0, classifyFile, compileClassifyRules, decodeGitDiffPathToken, diffHasSecuritySeam, isProsePath, matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";
import { resolveDynamicAngles } from "../../packages/core/src/analysis/change-classifier.mts";
import { resolveGateAnglesDynamic } from "../../packages/core/src/loop/gate-angle-selection.mts";
import { touchesRiskPath } from "../../packages/core/src/loop/gate-dispatch-policy.mts";
import { filterDiffForInline } from "../../packages/core/src/loop/review-dispatch-plan.mts";
import { buildAdjacentBundle, classifyStripReason } from "../../scripts/github/build-adjacent-bundle.mts";
import { captureDiffFromBase } from "../../scripts/lib/git-delta.mts";
import { resolveDiffScope } from "../../scripts/github/write-gate-context.mts";
import { parseDiffFileBlocks } from "../../packages/core/src/analysis/diff-analyzer.mts";
import { captureChangedFilesBetween, captureMainRelativeChangedFilesSince, parseChangedFiles } from "../../scripts/lib/git-delta.mts";
import { computeSizeBudget, countCommentChangedLinesByFile, parseNumstatZ } from "../../packages/core/src/loop/size-budget.mts";
import { isCommentLine } from "../../scripts/lib/comment-line.mts";
import { evaluateCommentDiscipline } from "../../scripts/loop/check-comment-discipline.mts";
import { evaluateSpawnTimeout } from "../../scripts/loop/check-spawn-timeout.mts";
import { detectMergeBaseChangedFiles, detectWorkingTreeChangedFiles } from "../../scripts/loop/detect-change-scope.mts";
import { parseNameStatus } from "../../scripts/loop/_adr-tripwire.mts";
import { checkBaseFreshness } from "../../scripts/loop/pre-write-remote-freshness-guard.mts";
import { runCli as runRefinementAudit } from "../../scripts/loop/run-refinement-audit.mts";
import { exitCodeOf, runGitFixture } from "../_helpers.mjs";

// [label, path at head, path at base (rename or deletion), why the filtered diff excludes it]
const TABLE = [
  ["ASCII", "scripts/plain.mjs"],
  ["non-ASCII", "scripts/ümlaut-€-𝄞.mjs"],
  ["double quote", 'scripts/é"quoted".mjs'],
  ["backslash", "scripts/back\\slash.mjs"],
  ["directory with a backslash", "scripts/back\\dir/inner.mjs"],
  ["control characters", "scripts/bell\u0007\r\ttab.mjs"],
  ["trailing space", "scripts/trailing.mjs "],
  ["rename", 'scripts/re"named é.mjs', "scripts/old name.mjs"],
  ["rename from a quoted name", "scripts/unquoted.mjs", 'scripts/old "é".mjs'],
  ["rename under a directory ending in ' b'", "scripts/d b/moved.mjs", "scripts/d b/from.mjs"],
  ["deletion under a directory ending in ' b'", null, "scripts/d b/gone.mjs"],
  ["non-code category", 'docs/é "note".md'],
  ["default exclusion", 'dist/gén "x".mjs', null, "default"],
  ["configured exclusion", 'gen/é "y".mjs', null, "configured"],
];
const excludeGlobs = ["gen/**"];
const paths = TABLE.map(([, head, base]) => head ?? base).sort();
const kept = TABLE.filter((row) => !row[3]).map(([, head, base]) => head ?? base).sort();
// Whitespace at the end of a name does not change its file kind.
const isCodeName = (name) => name.trimEnd().endsWith(".mjs");
const code = TABLE.map(([, head]) => head).filter((head) => head && isCodeName(head)).sort();
const renameSources = TABLE.filter(([, head, base]) => head && base).map(([, , base]) => base).sort();

let repoRoot;
let diff;

const gitIn = (cwd, ...args) => runGitFixture(cwd, args);
const git = (...args) => gitIn(repoRoot, ...args);
const put = async (file, text, root = repoRoot) => {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), text);
};
const body = (name) => Array.from({ length: 12 }, (_, i) => `export const v${i} = ${JSON.stringify(`${name}-${i}`)};`).join("\n") + "\n";
const init = async (prefix, files) => {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  gitIn(root, "init", "-q", "-b", "main");
  for (const [file, text] of files) await put(file, text, root);
  gitIn(root, "add", "-A");
  gitIn(root, "commit", "-q", "-m", "base");
  gitIn(root, "branch", "base");
  return root;
};

before(async () => {
  repoRoot = await init("gate-diff-paths-", [["README.md", "base\n"], ...TABLE.filter((row) => row[2]).map(([label, , base]) => [base, body(label)])]);
  for (const [label, head, base] of TABLE) {
    if (base) await rm(path.join(repoRoot, base));
    if (head) await put(head, `${base ? body(label) : ""}// see #12\nspawnSync("git", []);\n`);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "head");
  diff = captureDiffFromBase("base", { repoRoot });
});

after(async () => rm(repoRoot, { recursive: true, force: true }));

describe("gate diff path text", () => {
  it("file list readers give the same text for each path", async () => {
    assert.deepEqual(parseChangedFiles(diff.nameStatusOutput).sort(), paths);
    assert.deepEqual(analyzeT0(diff.nameStatusOutput).files.sort(), paths);
    assert.deepEqual(parseNameStatus(diff.nameStatusOutput).map((f) => f.path).sort(), paths);
    assert.deepEqual((await captureChangedFilesBetween({ base: "base", repoRoot })).changedFiles.sort(), paths);
    const delta = await captureMainRelativeChangedFilesSince({ base: "base", mainRef: "base", repoRoot });
    assert.deepEqual(delta.changedFiles.sort(), paths);
    assert.deepEqual(delta.renameSources.sort(), renameSources);
    assert.deepEqual([...new Set(delta.incrementalFiles)].sort(), [...paths, ...renameSources].sort());
    const scope = await resolveDiffScope({ diff, repo: "o/r", pr: 1, gate: "draft_gate", headSha: "a".repeat(40), tmpRoot: repoRoot }, { repoRoot });
    assert.deepEqual([...scope.changedFiles].sort(), paths);
    const { files, stripped, missing } = scope.adjacentCode;
    const bundled = [...[...files, ...stripped].filter((f) => f.role === "changed").map((f) => f.path), ...missing];
    assert.deepEqual(bundled.sort(), paths);
    assert.deepEqual(missing, ["scripts/d b/gone.mjs"]);
    // The -z readers carry both rename ends.
    const ends = TABLE.flatMap(([, head, base]) => [head, base]).filter(Boolean).sort();
    assert.deepEqual(detectMergeBaseChangedFiles({ base: "base", head: "HEAD", cwd: repoRoot }).files.sort(), ends);
    assert.deepEqual(detectWorkingTreeChangedFiles({ base: "base", cwd: repoRoot }).files.sort(), ends);
  });

  it("the refinement audit and the freshness guard list each path", async () => {
    let stdout = "";
    const code = await exitCodeOf(runRefinementAudit)(["--root", repoRoot, "--paths", "scripts,docs"], { stdout: { write: (chunk) => { stdout += chunk; } } });
    assert.equal(code, 0);
    const tracked = TABLE.map(([, head]) => head).filter((head) => /^(?:scripts|docs)\//u.test(head ?? "")).sort();
    assert.deepEqual(JSON.parse(stdout).auditedFiles.map((file) => file.path).sort(), tracked);

    // A branch at the base content lacks the head commit, so every changed path is a foreign file.
    const clone = await mkdtemp(path.join(os.tmpdir(), "gate-diff-stale-"));
    try {
      gitIn(clone, "clone", "-q", repoRoot, ".");
      gitIn(clone, "checkout", "-q", "-b", "topic", "origin/base");
      await put("topic.txt", "topic\n", clone);
      gitIn(clone, "add", "-A");
      gitIn(clone, "commit", "-q", "-m", "topic");
      const freshness = await checkBaseFreshness({ base: "main", cwd: clone, trusted: true });
      // The diff runs from the base branch back, so a rename shows its base name.
      assert.deepEqual([...freshness.foreignFiles].sort(), TABLE.map(([, head, base]) => base ?? head).sort());
    } finally {
      await rm(clone, { recursive: true, force: true });
    }
  });

  it("keeps a trailing space on the last name-status row", () => {
    assert.deepEqual(analyzeT0("M\ta.mjs\nM\tb.mjs \n").files, ["a.mjs", "b.mjs "]);
    assert.deepEqual(parseChangedFiles("M\tb.mjs \r\n"), ["b.mjs "]);
  });

  it("diff block readers give the same text for each path", () => {
    assert.deepEqual(parseDiffFileBlocks(diff.diffOutput).map((b) => b.path).sort(), paths);
    const filtered = filterDiffForInline(diff.diffOutput, { excludeGlobs });
    assert.deepEqual(filtered.includedFiles.sort(), kept);
    assert.deepEqual(filtered.excludedFiles, TABLE.filter((row) => row[3]).map(([, head, , reason]) => ({ path: head, reason })));
  });

  it("diff line readers key each path by the same text", async () => {
    const numstat = parseNumstatZ(git("diff", "--numstat", "-z", "base...HEAD")).map((f) => f.path).sort();
    assert.deepEqual(numstat, paths);
    const written = TABLE.map(([, head]) => head).filter(Boolean).sort();
    assert.deepEqual([...countCommentChangedLinesByFile(diff.diffOutput, isCommentLine).keys()].sort(), written);
    const comments = await evaluateCommentDiscipline({ base: "base", repoRoot });
    assert.deepEqual(comments.findings.map((f) => f.path).sort(), code);
    const spawns = await evaluateSpawnTimeout({ base: "base", repoRoot });
    assert.deepEqual(spawns.findings.map((f) => f.file).sort(), code.filter((f) => f.startsWith("scripts/")));
  });

  it("each code path has the code category and selects the threat-model angle", () => {
    const blocks = parseDiffFileBlocks(diff.diffOutput);
    const texts = diff.diffOutput.split(/^(?=diff --git )/m);
    for (const [label, head] of TABLE.filter((row) => row[1])) {
      const index = blocks.findIndex((b) => b.path === head);
      const block = blocks[index];
      const blockText = texts[index];
      const isCode = isCodeName(head);
      assert.equal(classifyFile(block.path), isCode ? "code" : head.endsWith(".md") ? "docs" : "unknown", label);
      assert.equal(diffHasSecuritySeam(blockText), isCode, label);
      if (!isCode) continue;
      const nameStatus = diff.nameStatusOutput.split("\n").find((line) => analyzeT0(line).files[0] === head);
      const categories = analyzeDiff({ nameStatusOutput: nameStatus, diffOutput: blockText }).t1.changeCategories;
      const { recommendedAngles } = resolveDynamicAngles({ configuredAngles: ["threat-model"], changeCategories: categories });
      assert.deepEqual(recommendedAngles, ["threat-model"], label);
    }
    assert.equal(computeSizeBudget({ nameStatusOutput: diff.nameStatusOutput, diffOutput: diff.diffOutput, numstatOutput: git("diff", "--numstat", "-z", "base...HEAD"), excludedPaths: [], isCommentLine }).outcome, "pass");
  });

  it("angle resolution reads a quoted rename source as its path", async () => {
    const row = diff.nameStatusOutput.split("\n").find((line) => line.endsWith("\tscripts/unquoted.mjs"));
    const block = diff.diffOutput.split(/^(?=diff --git )/m).find((text) => text.includes("rename to scripts/unquoted.mjs"));
    // The tier applies only when both ends of the rename sit inside its path glob.
    const config = { gates: { draft: { angles: ["correctness", "docs"], tiers: [{ name: "scripts", match: { paths: ["scripts/**"] }, angles: ["docs"] }] } } };
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: { nameStatusOutput: `${row}\n`, diffOutput: block }, seamFirstRound: false });
    assert.deepEqual(result.recommendedAngles, ["docs"]);
  });

  it("expansion and reference readers give the same text for a quoted name", async () => {
    const source = "src/dev/nullé\"fns\".mjs"; // holds the substring "/dev/null"
    const template = 'app/é"m".rb';
    const fns = (value) => `export function writeState() {\n  return ${value};\n}\nexport function other() {\n  return 0;\n}\n`;
    const root = await init("gate-diff-refs-", [[source, fns(1)], [template, "def full_name\nend\n"], ["views/v.erb", "full_name\n"]]);
    try {
      await put(source, fns(2), root);
      await put(template, "end\n", root);
      gitIn(root, "commit", "-q", "-am", "head");
      const captured = captureDiffFromBase("base", { repoRoot: root });
      const bundle = await buildAdjacentBundle({ changedFiles: parseChangedFiles(captured.nameStatusOutput), repoRoot: root, diffText: captured.diffOutput });
      assert.deepEqual(bundle.expansion.files.map((f) => f.path), [source]);
      assert.deepEqual(bundle.files.filter((f) => f.role === "references").map((f) => [f.path, f.relatedTo]), [["views/v.erb", [template]]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("splits a header with no rename and no ---/+++ line", () => {
    const headers = [
      ["diff --git a/d b/x.png b/d b/x.png", "d b/x.png"],
      ['diff --git "a/src/x\\" dist/run.sh" "b/src/x\\" dist/run.sh"', 'src/x" dist/run.sh'],
    ];
    for (const [header, name] of headers) {
      for (const extra of ["old mode 100644\nnew mode 100755", "deleted file mode 100644", "Binary files differ"]) {
        const text = `${header}\n${extra}\n`;
        assert.equal(parseDiffFileBlocks(text)[0].path, name, text);
        assert.deepEqual(filterDiffForInline(text).includedFiles, [name], text);
      }
    }
  });

  it("matches the file kind without the whitespace at the end of a name", () => {
    assert.equal(classifyFile("scripts/trailing.mjs"), "code");
    assert.equal(classifyFile("scripts/trailing.mjs "), "code");
    assert.notEqual(classifyFile("docs/note.md "), "code");
    assert.notEqual(classifyFile(".nvmrc "), "code");
  });

  it("reads a backslash in a name as a name character, never as a separator", () => {
    assert.equal(matchesGlob("src\\a.mjs", "src/**"), false);
    assert.equal(matchesGlob("src/a\\b.mjs", "src/*"), true);
    assert.equal(isProsePath("docs\\articles\\a.html"), false);
    assert.equal(isProsePath("skills\\docs/README.md"), true);
    // A dev-loop config tail after a backslash is no config source, so it stays unknown.
    assert.equal(classifyFile("x\\.devloops", compileClassifyRules({ extensions: { docs: [".adoc"] } })), "unknown");
    assert.equal(classifyStripReason("dist\\a.mjs"), null);
    assert.equal(classifyStripReason("x\\bun.lock"), null);
    // The version-only exemption of one manifest must not reach the other name.
    assert.equal(touchesRiskPath(["a/x\\y/package.json"], [], ["a/x/y/package.json"]), true);
  });

  it("an exclude glob matches a name with a line break", () => {
    assert.equal(matchesGlob("gen/a\nb\u2028c.js", "gen/**"), true);
  });

  it("decodes each C escape git emits and keeps the whitespace of a name", () => {
    assert.equal(decodeGitDiffPathToken('"\\a\\b\\t\\n\\v\\f\\r\\"\\\\\\303\\251é𝄞"'), '\u0007\b\t\n\u000b\f\r"\\éé𝄞');
    assert.equal(decodeGitDiffPathToken("b/plain \t"), "b/plain ");
    assert.equal(decodeGitDiffPathToken(" x\u00a0"), " x\u00a0");
  });
});
