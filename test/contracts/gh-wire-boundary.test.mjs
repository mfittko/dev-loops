// The GitHub transport modules form a closed group: they import only each other and Node modules.
// A later move adds its module paths to GH_WIRE_MODULES; both checks then cover them.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "bun:test";
import ts from "typescript";

import * as primitives from "../../packages/core/src/cli/primitives.mjs";
import { flattenPaginatedSlurp, ghJson, parseJsonText } from "../../packages/core/src/github/gh.mjs";
import { resolveGhCallLogPath } from "../../packages/core/src/github/gh-call-log.mjs";
import * as issueOps from "../../packages/core/src/github/issue-ops.mjs";
import * as issueReads from "../../packages/core/src/github/issue-reads.mjs";
import * as prReads from "../../packages/core/src/github/pr-reads.mjs";
import * as surfaceScript from "../../scripts/github/_gate-finding-surface.mjs";
import * as captureScript from "../../scripts/github/capture-review-threads.mjs";
import * as listScript from "../../scripts/github/list-review-threads.mjs";
import * as postScript from "../../scripts/github/post-gate-findings.mjs";
import * as viewPrScript from "../../scripts/github/view-pr.mjs";
import * as reviewThreads from "../../packages/core/src/github/review-threads.mjs";
import { assertGhSuccess, runChild } from "../../packages/core/src/github/run-child.mjs";
import { isLiveExecutor } from "../../packages/core/src/github/test-mode-write-guard.mjs";
import { parseMainWorktreePath } from "../../packages/core/src/loop/worktree-guard.mjs";
import * as scriptPrimitives from "../../scripts/_cli-primitives.mjs";
import { runGitFixture } from "../_helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CORE = path.join(ROOT, "packages", "core");
const GH_WIRE_MODULES = [
  "github/run-child.mjs",
  "github/gh.mjs",
  "github/gh-call-log.mjs",
  "github/gh-throttle.mjs",
  "github/gh-throttle-slot.mjs",
  "github/test-mode-write-guard.mjs",
  "github/repo-slug.mjs",
  "projects/board-access.mjs",
  "github/pr-reads.mjs",
  "github/issue-reads.mjs",
  "github/ci-reads.mjs",
  "github/pr-writes.mjs",
  "github/issue-writes.mjs",
].map((file) => path.join(CORE, "src", file));
const SETTINGS = path.join(CORE, "src", "config", "gh-settings.mjs");
const EXPORTS = JSON.parse(readFileSync(path.join(CORE, "package.json"), "utf8")).exports;

// Each module reference in `source`: static imports, re-exports, dynamic imports and `new URL(x, import.meta.url)`.
// A dynamic import or `new URL` without a literal target has `target: null`.
function referencesOf(source) {
  const refs = [];
  const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : null);
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      refs.push({ form: "static", target: literal(node.moduleSpecifier) });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      refs.push({ form: "dynamic", target: literal(node.arguments[0]) });
    } else if (ts.isNewExpression(node) && node.expression.getText() === "URL" && node.arguments?.[1]?.getText() === "import.meta.url") {
      refs.push({ form: "url", target: literal(node.arguments[0]) });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("module.mjs", source, ts.ScriptTarget.Latest, true));
  return refs;
}

const resolveTarget = (importer, target) => {
  if (target.startsWith(".")) return path.resolve(path.dirname(importer), target);
  const subpath = target === "@dev-loops/core" ? "." : target.replace(/^@dev-loops\/core\//, "./");
  return subpath !== target && EXPORTS[subpath] ? path.join(CORE, EXPORTS[subpath]) : null;
};

const outsideTargets = (file, source) => referencesOf(source)
  .filter(({ target }) => target === null || !(isBuiltin(target) || (target.startsWith(".") && GH_WIRE_MODULES.includes(resolveTarget(file, target)))))
  .map(({ form, target }) => `${path.relative(ROOT, file)} -> ${target ?? `<non-literal ${form} target>`}`);

test("the gh transport modules import only each other and Node modules", () => {
  assert.deepEqual(GH_WIRE_MODULES.flatMap((file) => outsideTargets(file, readFileSync(file, "utf8"))), []);
});

test("an outside target is reported in each form", () => {
  const file = path.join(CORE, "src", "github", "gh.mjs");
  for (const source of [
    'import { x } from "../config/config.mjs";',
    'export { x } from "../config/config.mjs";',
    'const load = () => import("../config/config.mjs");',
    'const url = new URL("../config/config.mjs", import.meta.url);',
    'import x from "yaml";',
    "const load = (name) => import(name);",
    "const url = (name) => new URL(name, import.meta.url);",
  ]) assert.equal(outsideTargets(file, source).length, 1, source);
  assert.deepEqual(outsideTargets(file, 'import "node:fs"; import "./repo-slug.mjs"; // import("../x.mjs")'), []);
});

const sourceFiles = () => ["scripts", "cli", "packages/core/src"].flatMap((dir) =>
  readdirSync(path.join(ROOT, dir), { recursive: true }).filter((name) => name.endsWith(".mjs")).map((name) => path.join(ROOT, dir, name)));

test("every importer of a gh transport module loads config/gh-settings.mjs", () => {
  const paced = GH_WIRE_MODULES.filter((file) => !file.endsWith("repo-slug.mjs"));
  const cache = new Map();
  const staticImports = (file) => {
    if (!cache.has(file)) {
      cache.set(file, existsSync(file)
        ? referencesOf(readFileSync(file, "utf8")).filter((ref) => ref.form === "static").map((ref) => resolveTarget(file, ref.target)).filter(Boolean)
        : []);
    }
    return cache.get(file);
  };
  const loadsSettings = (entry) => {
    const seen = new Set([entry]);
    for (const file of seen) for (const next of staticImports(file)) seen.add(next);
    return seen.has(SETTINGS);
  };
  const importers = sourceFiles().filter((file) => !GH_WIRE_MODULES.includes(file) && file !== SETTINGS && staticImports(file).some((target) => paced.includes(target)));
  assert.ok(importers.length > 0);
  assert.deepEqual(importers.filter((file) => !loadsSettings(file)).map((file) => path.relative(ROOT, file)), []);
});

test("runChild has exactly one instance", async () => {
  assert.equal(primitives.runChild, runChild);
  assert.equal(scriptPrimitives.runChild, runChild);
  assert.ok(isLiveExecutor(runChild));
  const bin = await mkdtemp(path.join(os.tmpdir(), "gh-wire-once-"));
  const savedPath = process.env.PATH;
  try {
    await writeFile(path.join(bin, "gh"), `#!/bin/sh\nif [ -e "${bin}/seen" ]; then echo '{"ok":true}'; exit 0; fi\n: > "${bin}/seen"\necho 'You have exceeded a secondary rate limit' >&2\nexit 1\n`);
    chmodSync(path.join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    const sleeps = [];
    const env = { ...process.env, DEV_LOOPS_GH_STUB: "1" };
    assert.deepEqual(await ghJson(["api", "x"], { env, runChild, sleep: async (ms) => sleeps.push(ms) }), { ok: true });
    assert.deepEqual(sleeps, [30_000]);
  } finally {
    process.env.PATH = savedPath;
    await rm(bin, { recursive: true, force: true });
  }
});

test("the old import paths return the same functions", () => {
  assert.equal(primitives.runChild, runChild);
  assert.equal(reviewThreads.parseJsonText, parseJsonText);
  assert.equal(primitives.assertGhSuccess, assertGhSuccess);
  assert.equal(scriptPrimitives.assertGhSuccess, assertGhSuccess);
  for (const name of ["viewIssue", "VIEW_ISSUE_DEFAULT_FIELDS", "ISSUE_PARENT_QUERY", "buildIssueParentGhArgs"]) {
    assert.ok(issueReads[name], name);
    assert.equal(issueOps[name], issueReads[name], name);
  }
});

test("the old import paths of the reads return the same functions and constants", () => {
  assert.equal(viewPrScript.viewPr, prReads.viewPr);
  assert.equal(captureScript.REVIEW_THREADS_QUERY, prReads.REVIEW_THREADS_QUERY);
  assert.equal(listScript.LIST_REVIEW_THREADS_QUERY, prReads.LIST_REVIEW_THREADS_QUERY);
  assert.equal(postScript.flattenPaginatedSlurp, flattenPaginatedSlurp);
  assert.equal(postScript.listIssueComments, prReads.listIssueComments);
  for (const name of ["listRestPrReviews", "prReviewsApiPath", "prReviewsApiArgs"]) assert.equal(surfaceScript[name], prReads[name], name);
});

describe("the call log resolves the same main checkout as parseMainWorktreePath", () => {
  const assertSame = (dir) => {
    const main = parseMainWorktreePath(runGitFixture(dir, ["worktree", "list"]));
    assert.ok(main);
    assert.equal(resolveGhCallLogPath(dir, {}), path.join(main, "tmp", "gh-calls.jsonl"));
  };

  test("a main checkout with a space, its linked worktree and a bare repository's worktree", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "gh-wire-repo-"));
    const saved = Object.entries(process.env).filter(([key]) => key.startsWith("GIT_"));
    for (const [key] of saved) delete process.env[key];
    try {
      const main = path.join(root, "main checkout");
      runGitFixture(root, ["init", "-q", main]);
      runGitFixture(main, ["commit", "-q", "--allow-empty", "-m", "init"]);
      runGitFixture(main, ["worktree", "add", "-q", path.join(root, "linked")]);
      runGitFixture(root, ["clone", "-q", "--bare", main, "bare.git"]);
      runGitFixture(path.join(root, "bare.git"), ["worktree", "add", "-q", path.join(root, "from-bare"), "-b", "from-bare"]);
      for (const dir of ["main checkout", "linked", "from-bare"]) assertSame(path.join(root, dir));
    } finally {
      for (const [key, value] of saved) process.env[key] = value;
      await rm(root, { recursive: true, force: true });
    }
  });
});
