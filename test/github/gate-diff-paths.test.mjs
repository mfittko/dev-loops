// One table of path names through each reader of the gate diff file list and of the diff text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { analyzeDiff, analyzeT0, classifyFile, decodeGitDiffPathToken, diffHasSecuritySeam } from "@dev-loops/core/analysis/diff-analyzer";
import { resolveDynamicAngles } from "../../packages/core/src/analysis/change-classifier.mjs";
import { filterDiffForInline } from "../../packages/core/src/loop/review-dispatch-plan.mjs";
import { captureDiffFromBase, parseDiffFileBlocks, resolveDiffScope } from "../../scripts/github/write-gate-context.mjs";
import { captureChangedFilesBetween, captureMainRelativeChangedFilesSince, parseChangedFiles } from "../../scripts/lib/git-delta.mjs";
import { computeSizeBudget, countCommentChangedLinesByFile, parseNumstatZ } from "../../scripts/loop/check-size-budget.mjs";
import { evaluateCommentDiscipline } from "../../scripts/loop/check-comment-discipline.mjs";
import { evaluateSpawnTimeout } from "../../scripts/loop/check-spawn-timeout.mjs";
import { detectMergeBaseChangedFiles, detectWorkingTreeChangedFiles } from "../../scripts/loop/detect-change-scope.mjs";

// [label, path at head, path at base (rename or deletion), excluded from the filtered diff]
const TABLE = [
  ["ASCII", "scripts/plain.mjs"],
  ["non-ASCII", "scripts/ümlaut-€-𝄞.mjs"],
  ["double quote", 'scripts/é"quoted".mjs'],
  ["backslash", "scripts/back\\slash.mjs"],
  ["control characters", "scripts/bell\u0007\r\ttab.mjs"],
  ["rename", 'scripts/re"named é.mjs', "scripts/old name.mjs"],
  ["rename under a directory ending in ' b'", "scripts/d b/moved.mjs", "scripts/d b/from.mjs"],
  ["deletion under a directory ending in ' b'", null, "scripts/d b/gone.mjs"],
  ["excluded path", 'dist/gén "x".mjs', null, true],
];
const paths = TABLE.map(([, head, base]) => head ?? base).sort();
const kept = TABLE.filter((row) => !row[3]).map(([, head, base]) => head ?? base).sort();
const written = TABLE.map(([, head]) => head).filter(Boolean).sort();

let repoRoot;
let diff;

const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repoRoot, stdio: "pipe" }).toString();
const put = async (file, text) => {
  await mkdir(path.dirname(path.join(repoRoot, file)), { recursive: true });
  await writeFile(path.join(repoRoot, file), text);
};
const body = (name) => Array.from({ length: 12 }, (_, i) => `export const v${i} = ${JSON.stringify(`${name}-${i}`)};`).join("\n") + "\n";

before(async () => {
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-diff-paths-"));
  git("init", "-q", "-b", "main");
  for (const [label, , base] of TABLE) if (base) await put(base, body(label));
  await put("README.md", "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("branch", "base");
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
    assert.deepEqual((await captureChangedFilesBetween({ base: "base", repoRoot })).changedFiles.sort(), paths);
    const delta = await captureMainRelativeChangedFilesSince({ base: "base", mainRef: "base", repoRoot });
    assert.deepEqual(delta.changedFiles.sort(), paths);
    assert.deepEqual(delta.renameSources.sort(), ["scripts/d b/from.mjs", "scripts/old name.mjs"]);
    assert.deepEqual([...new Set(delta.incrementalFiles)].sort(), [...paths, ...delta.renameSources].sort());
    const scope = await resolveDiffScope({ diff, repo: "o/r", pr: 1, gate: "draft_gate", headSha: "a".repeat(40), tmpRoot: repoRoot }, { repoRoot });
    assert.deepEqual([...scope.changedFiles].sort(), paths);
    const { files, stripped, missing } = scope.adjacentCode;
    const bundled = [...[...files, ...stripped].filter((f) => f.role === "changed").map((f) => f.path), ...missing];
    assert.deepEqual(bundled.sort(), paths);
    // The -z readers carry both rename ends.
    const ends = TABLE.flatMap(([, head, base]) => [head, base]).filter(Boolean).sort();
    assert.deepEqual(detectMergeBaseChangedFiles({ base: "base", head: "HEAD", cwd: repoRoot }).files.sort(), ends);
    assert.deepEqual(detectWorkingTreeChangedFiles({ base: "base", cwd: repoRoot }).files.sort(), ends);
  });

  it("diff block readers give the same text for each path", () => {
    assert.deepEqual(parseDiffFileBlocks(diff.diffOutput).map((b) => b.path).sort(), paths);
    const filtered = filterDiffForInline(diff.diffOutput);
    assert.deepEqual(filtered.includedFiles.sort(), kept);
    assert.deepEqual(filtered.excludedFiles, [{ path: 'dist/gén "x".mjs', reason: "default" }]);
  });

  it("diff line readers key each path by the same text", async () => {
    const numstat = parseNumstatZ(git("diff", "--numstat", "-z", "base...HEAD")).map((f) => f.path).sort();
    assert.deepEqual(numstat, paths);
    assert.deepEqual([...countCommentChangedLinesByFile(diff.diffOutput).keys()].sort(), written);
    const comments = await evaluateCommentDiscipline({ base: "base", repoRoot });
    assert.deepEqual(comments.findings.map((f) => f.path).sort(), written);
    const spawns = await evaluateSpawnTimeout({ base: "base", repoRoot });
    assert.deepEqual(spawns.findings.map((f) => f.file).sort(), written.filter((f) => f.startsWith("scripts/")));
  });

  it("each path has the code category and selects the threat-model angle", () => {
    const blocks = parseDiffFileBlocks(diff.diffOutput);
    for (const [label, head] of TABLE.filter((row) => row[1])) {
      const block = blocks.find((b) => b.path === head);
      const blockText = [block.header, ...block.hunks].join("\n");
      assert.equal(classifyFile(block.path), "code", label);
      assert.equal(diffHasSecuritySeam(blockText), true, label);
      const nameStatus = diff.nameStatusOutput.split("\n").find((line) => analyzeT0(line).files[0] === head);
      const categories = analyzeDiff({ nameStatusOutput: nameStatus, diffOutput: blockText }).t1.changeCategories;
      const { recommendedAngles } = resolveDynamicAngles({ configuredAngles: ["threat-model"], changeCategories: categories });
      assert.deepEqual(recommendedAngles, ["threat-model"], label);
    }
    assert.equal(computeSizeBudget({ nameStatusOutput: diff.nameStatusOutput, diffOutput: diff.diffOutput, numstatOutput: git("diff", "--numstat", "-z", "base...HEAD") }).outcome, "pass");
  });

  it("splits a header with no rename and no ---/+++ line under a directory ending in ' b'", () => {
    for (const extra of ["old mode 100644\nnew mode 100755", "deleted file mode 100644", "Binary files a/d b/x.png and b/d b/x.png differ"]) {
      const text = `diff --git a/d b/x.png b/d b/x.png\n${extra}\n`;
      assert.equal(parseDiffFileBlocks(text)[0].path, "d b/x.png", extra);
      assert.deepEqual(filterDiffForInline(text).includedFiles, ["d b/x.png"], extra);
    }
  });

  it("decodes each C escape git emits", () => {
    assert.equal(decodeGitDiffPathToken('"\\a\\b\\t\\n\\v\\f\\r\\"\\\\\\303\\251é𝄞"'), '\u0007\b\t\n\u000b\f\r"\\éé𝄞');
    assert.equal(decodeGitDiffPathToken(" b/plain\t"), "b/plain");
  });
});
