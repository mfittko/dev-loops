// Path lists and shipped command text hold for a source file under either extension.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import { RISK_PATH_DENYLIST_DEFAULT, touchesRiskPath } from "@dev-loops/core/config";
import { readValidationPaths } from "@dev-loops/core/loop/validation-classify";
import { classifyRenderedArtifactPath, REGISTERED_ARTIFACT_PATHS, VIEWER_SOURCE_PATHS } from "../../packages/core/src/loop/ui-e2e-scoping.mjs";
import { classifyInspectRunViewerCiChanges, INSPECT_RUN_VIEWER_RELEVANT_EXACT_PATHS, INSPECT_RUN_VIEWER_RELEVANT_PREFIXES } from "../../scripts/loop/inspect-run-viewer-ci-changes.mjs";
import { classifyRenderedArtifactCiChanges, COMMON_EXACT_PATHS, COMMON_PREFIXES, GH_WIRE_EXACT_PATHS } from "../../scripts/loop/rendered-artifact-ci-changes.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const read = (file) => readFile(path.join(REPO, file), "utf8");

/** `list: path` for each literal entry without a file; `x.m*s` is literal and needs `x.mjs` or `x.mts`. */
function missingPaths(lists) {
  return Object.entries(lists).flatMap(([list, entries]) => entries
    .filter((entry) => !entry.replace(/\.m\*s$/, "").includes("*"))
    .filter((entry) => !(entry.endsWith(".m*s") ? ["mjs", "mts"].map((ext) => entry.replace(/m\*s$/, ext)) : [entry])
      .some((file) => existsSync(path.join(REPO, file))))
    .map((entry) => `${list}: ${entry}`));
}

test("each literal path of the risk, browser-test and .devloops lists has a file", () => {
  assert.deepEqual(missingPaths({
    RISK_PATH_DENYLIST_DEFAULT,
    COMMON_EXACT_PATHS,
    COMMON_PREFIXES,
    GH_WIRE_EXACT_PATHS,
    INSPECT_RUN_VIEWER_RELEVANT_EXACT_PATHS,
    INSPECT_RUN_VIEWER_RELEVANT_PREFIXES,
    VIEWER_SOURCE_PATHS,
    REGISTERED_ARTIFACT_PATHS,
    ".devloops validation.paths match": readValidationPaths(REPO).flatMap((rule) => [rule.match].flat()),
  }), []);
});

test("a literal path without a file is named with its list", () => {
  assert.deepEqual(missingPaths({ SOME_LIST: ["scripts/none.m*s", "scripts/none.yml", "scripts/loop/consolidate-fanin.m*s"] }),
    ["SOME_LIST: scripts/none.m*s", "SOME_LIST: scripts/none.yml"]);
});

test("the risk-path list selects a moved file under both extensions", () => {
  for (const ext of ["mjs", "mts"]) assert.equal(touchesRiskPath([`scripts/loop/consolidate-fanin.${ext}`]), true, ext);
});

test("each browser-test list selects a moved file under both extensions", () => {
  for (const ext of ["mjs", "mts"]) {
    const rendered = classifyRenderedArtifactCiChanges([`scripts/loop/ui-review-capture.${ext}`, `scripts/run-bun-test.${ext}`]);
    assert.deepEqual([rendered.presentations, rendered.ghWire], [true, true], ext);
    assert.equal(classifyInspectRunViewerCiChanges([`scripts/loop/usability-driver.${ext}`]).shouldRun, true, ext);
    assert.equal(classifyRenderedArtifactPath(`scripts/loop/inspect-run-viewer.${ext}`)?.kind, "viewer", ext);
  }
});

async function shippedFiles(dir) {
  return (await readdir(path.join(REPO, dir), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(md|ts|mjs|json|yaml)$/.test(entry.name) && !/(^|\/)(node_modules|scripts)(\/|$)/.test(path.relative(REPO, entry.parentPath).replace(/^skills\/dev-loop\//, "")))
    .map((entry) => path.relative(REPO, path.join(entry.parentPath, entry.name)));
}

const DIRECT_CALL = /\b(node|bun)((?:\s+run)?(?:\s+--?[\w=-]+)*)\s+["']?([^\s"'`]*\bscripts>?\/[^\s"'`)]+)/g;

/** The direct script calls of `text` that are not the one shipped form, or that name no script. */
function badCalls(text) {
  return [...text.matchAll(DIRECT_CALL)].flatMap(([call, interpreter, options, target]) => {
    // A glob names a family of scripts. `<emitting-root>` is the fixer's resolved toolchain root; skill scripts stay `.mjs`.
    if (target.includes("*") || /^<dev-loops-package-root>\/skills\/dev-loop\/scripts\//.test(target)) return [];
    const script = /^<(?:dev-loops-package|emitting)-root>\/(scripts\/[\w./-]+)\.mjs$/.exec(target.replace(/[.,:;]+$/, ""))?.[1];
    return interpreter === "node" && !options && script &&["mjs", "mts"].some((ext) => existsSync(path.join(REPO, `${script}.${ext}`))) ? [] : [call];
  });
}

test("shipped text starts a script only through the package-root form, and each script exists", async () => {
  // The packed package holds the built `.mjs` of every script.
  assert.ok(JSON.parse(await read("package.json")).files.includes("scripts/"));
  const files = (await Promise.all(["skills", "agents", "commands", "extension"].map(shippedFiles))).flat();
  assert.ok(files.length > 50);
  const offenders = [];
  for (const file of files) offenders.push(...badCalls(await read(file)).map((call) => `${file}: ${call}`));
  assert.deepEqual(offenders, []);
});

test("a repo-relative call, a bun call and a missing script are reported", () => {
  for (const text of ["node scripts/github/view-pr.mjs", "bun <dev-loops-package-root>/scripts/github/view-pr.mjs", "node <dev-loops-package-root>/scripts/none.mjs", "`node\n  scripts/github/view-pr.mjs`", "bun run scripts/github/view-pr.mjs", "node --no-warnings scripts/github/view-pr.mjs", "node --no-warnings <dev-loops-package-root>/scripts/github/view-pr.mjs", "node <resolved-skill-scripts>/github/view-pr.mjs"]) {
    assert.equal(badCalls(text).length, 1, text);
  }
  assert.deepEqual(badCalls("node <dev-loops-package-root>/scripts/github/view-pr.mjs --pr 1"), []);
});

test("the rendered Claude Code text holds only the launcher form", async () => {
  const files = (await Promise.all([".claude/skills", ".claude/agents", ".claude/commands"].map(shippedFiles))).flat();
  assert.ok(files.length > 20);
  const offenders = [];
  for (const file of files) {
    offenders.push(...[...(await read(file)).matchAll(DIRECT_CALL)].filter(([, , , target]) =>!target.startsWith("<emitting-root>/")).map(([call]) => `${file}: ${call}`));
  }
  assert.deepEqual(offenders, []);
});
