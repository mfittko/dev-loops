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

import * as primitives from "../../packages/core/src/cli/primitives.mts";
import { flattenPaginatedSlurp, ghJson, parseJsonText } from "../../packages/core/src/github/gh.mts";
import { resolveGhCallLogPath } from "../../packages/core/src/github/gh-call-log.mts";
import * as issueOps from "../../packages/core/src/github/issue-ops.mts";
import * as issueReads from "../../packages/core/src/github/issue-reads.mts";
import * as prReads from "../../packages/core/src/github/pr-reads.mts";
import * as surfaceScript from "../../scripts/github/_gate-finding-surface.mts";
import * as captureScript from "../../scripts/github/capture-review-threads.mts";
import * as listScript from "../../scripts/github/list-review-threads.mts";
import * as postScript from "../../scripts/github/post-gate-findings.mts";
import * as viewPrScript from "../../scripts/github/view-pr.mts";
import * as reviewThreads from "../../packages/core/src/github/review-threads.mts";
import { assertGhSuccess, runChild } from "../../packages/core/src/github/run-child.mts";
import { isLiveExecutor } from "../../packages/core/src/github/test-mode-write-guard.mts";
import { parseMainWorktreePath } from "../../packages/core/src/loop/worktree-guard.mjs";
import * as scriptPrimitives from "../../scripts/_cli-primitives.mts";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { commandName, runGitFixture, withFiles } from "../_helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CORE = path.join(ROOT, "packages", "core");
const GH_WIRE_MODULES = [
  "github/run-child.mjs",
  "github/gh.mjs",
  "github/gh-call-log.mjs",
  "github/gh-throttle.mjs",
  "github/test-mode-write-guard.mjs",
  "github/repo-slug.mjs",
  "projects/board-access.mjs",
  "github/pr-reads.mjs",
  "github/issue-reads.mjs",
  "github/ci-reads.mjs",
  "github/pr-writes.mjs",
  "github/issue-writes.mjs",
  "github/rest-reads.mjs",
  "loop/git-env.mjs",
  "github/ci-issue-transport.mjs",
  "github/write-transport.mjs",
  "github/board-transport.mjs",
].map((file) => resolveScriptPath(file, path.join(CORE, "src")));
// Members of the group that moved to packages/gh-wire; their old path is one export statement.
const RE_EXPORTS = [
  "github/repo-slug.mjs",
  "github/run-child.mjs",
  "github/gh.mjs",
  "github/gh-call-log.mjs",
  "github/gh-throttle.mjs",
  "github/test-mode-write-guard.mjs",
  "github/rest-reads.mjs",
  "loop/git-env.mjs",
  "github/ci-issue-transport.mjs",
  "github/write-transport.mjs",
  "github/board-transport.mjs",
].map((file) => resolveScriptPath(file, path.join(CORE, "src")));
const PACKAGE = "@dev-loops/gh-wire";
const PACKAGE_DIR = path.join(ROOT, "packages", "gh-wire");
const SETTINGS = resolveScriptPath("config/gh-settings.mjs", path.join(CORE, "src"));
const EXPORTS = JSON.parse(readFileSync(path.join(CORE, "package.json"), "utf8")).exports;

// Each module reference in `source`: static imports, re-exports, dynamic imports and `new URL(x, import.meta.url)`.
// A dynamic import or `new URL` without a literal target has `target: null`.
function referencesOf(source, fileName = "module.mjs") {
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
  visit(ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true));
  return refs;
}

const resolveTarget = (importer, target) => {
  if (target.startsWith(".")) return path.resolve(path.dirname(importer), target);
  const subpath = target === "@dev-loops/core" ? "." : target.replace(/^@dev-loops\/core\//, "./");
  return subpath !== target && EXPORTS[subpath] ? path.join(CORE, EXPORTS[subpath]) : null;
};

const outsideTargets = (file, source) => referencesOf(source)
  .filter(({ target }) => target === null || !(isBuiltin(target) || (target === PACKAGE && RE_EXPORTS.includes(file)) || (target.startsWith(".") && GH_WIRE_MODULES.map(commandName).includes(commandName(resolveTarget(file, target))))))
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

const sourceFiles = (dirs = ["scripts", "cli", "packages/core/src"], pattern = /\.m[jt]s$/u, root = ROOT) => dirs.flatMap((dir) =>
  readdirSync(path.join(root, dir), { recursive: true }).filter((name) => pattern.test(name)).map((name) => path.join(root, dir, name)));

test("the importer scans read .mts files and report a direct package import in one", () =>
  withFiles({ "scripts/github/x.mts": 'import { parseRepoSlug } from "@dev-loops/gh-wire";\n' }, (root) => {
    const [file] = sourceFiles(["scripts"], undefined, root);
    assert.equal(directImports(file, readFileSync(file, "utf8")).length, 1);
  }));

// The release approval check runs without node_modules, so it starts the slot script by path.
const startsSlotScript = (file, { form, target }) => form === "url" && target.endsWith("/gh-wire/src/gh-throttle-slot.ts")
  && file === path.join(ROOT, "scripts", "release", "verify-release-approval.mts");

// A package import by name, or by a relative path into packages/gh-wire, outside a re-export file.
const directImports = (file, source) => (RE_EXPORTS.includes(file) ? [] : referencesOf(source, file)
  .filter((ref) => !(ref.target && startsSlotScript(file, ref)))
  .filter(({ target }) => target !== null && (target === PACKAGE || target.startsWith(`${PACKAGE}/`)
    || (target.startsWith(".") && path.resolve(path.dirname(file), target).startsWith(`${PACKAGE_DIR}${path.sep}`))))
  .map(({ target }) => `${path.relative(ROOT, file)} -> ${target}`));

test("only the re-export files in core import @dev-loops/gh-wire", () => {
  const files = sourceFiles(["scripts", "cli", "lib", "extension", "packages/core/src"], /\.(?:mjs|mts|js|ts)$/u);
  assert.ok(RE_EXPORTS.every((file) => files.includes(file)));
  assert.deepEqual(files.flatMap((file) => directImports(file, readFileSync(file, "utf8"))), []);
});

test("a script with a direct import of the package is reported", () => {
  const script = path.join(ROOT, "scripts", "github", "x.mjs");
  for (const source of [
    'import { parseRepoSlug } from "@dev-loops/gh-wire";',
    'const load = () => import("@dev-loops/gh-wire");',
    'export * from "../../packages/gh-wire/src/index.ts";',
  ]) assert.equal(directImports(script, source).length, 1, source);
  assert.equal(directImports(path.join(ROOT, "extension", "x.ts"), 'import type { RepoSlug } from "@dev-loops/gh-wire";').length, 1);
  // The slot script exemption covers only the `new URL` form in the release approval check.
  assert.equal(directImports(script, 'const url = new URL("../../packages/gh-wire/src/gh-throttle-slot.ts", import.meta.url);').length, 1);
  assert.equal(directImports(path.join(ROOT, "scripts", "release", "verify-release-approval.mts"), 'import "../../packages/gh-wire/src/gh-throttle-slot.ts";').length, 1);
  assert.deepEqual(directImports(script, 'import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";'), []);
});

test("each re-export file is one export statement from the package and exports the package's own values", async () => {
  const wire = await import(PACKAGE);
  for (const file of RE_EXPORTS) {
    const { statements } = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    assert.equal(statements.length, 1, file);
    assert.ok(ts.isExportDeclaration(statements[0]) && statements[0].exportClause && statements[0].moduleSpecifier.text === PACKAGE, file);
    const old = await import(file);
    for (const name of Object.keys(old)) assert.equal(old[name], wire[name], name);
  }
  assert.deepEqual(Object.keys(await import(RE_EXPORTS[0])).sort(), [
    "dedupeRepoSlugOptions", "detectRepoSlug", "isSafeRepoSegment", "normalizeRepoSlug", "parseGitHubRemoteSlug",
    "parseRepoSlug", "parseRepoSlugParts", "repoSlugEquals", "tryNormalizeRepoSlug",
  ]);
});

const networkImports = (file, source) => referencesOf(source, file)
  .filter(({ target }) => /^(?:node:)?(?:dgram|dns|http|http2|https|net|tls)(?:\/|$)/u.test(target ?? ""))
  .map(({ target }) => `${path.relative(ROOT, file)} -> ${target}`);

test("the package sources import only Node modules, each other and the declared dependencies", () => {
  const src = path.join(PACKAGE_DIR, "src");
  const files = sourceFiles(["packages/gh-wire/src"], /\.ts$/u);
  const declared = Object.keys(JSON.parse(readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8")).dependencies);
  const outside = files.flatMap((file) => referencesOf(readFileSync(file, "utf8"), file)
    .filter(({ target }) => target === null || !(isBuiltin(target) || declared.includes(target) || (target.startsWith(".") && path.resolve(path.dirname(file), target).startsWith(`${src}${path.sep}`))))
    .map(({ target }) => `${path.relative(ROOT, file)} -> ${target}`));
  assert.deepEqual(outside, []);
  assert.deepEqual(files.flatMap((file) => networkImports(file, readFileSync(file, "utf8"))), []);
});

test("a network module import in the package sources is reported", () => {
  const file = path.join(PACKAGE_DIR, "src", "gh.ts");
  for (const source of ['import https from "node:https";', 'import { lookup } from "dns/promises";']) {
    assert.equal(networkImports(file, source).length, 1, source);
  }
  assert.deepEqual(networkImports(file, 'import { spawn } from "node:child_process";'), []);
});

test("every importer of a gh transport module loads config/gh-settings.mjs", () => {
  // repo-slug and git-env send no gh call, so their importers need no pacing settings.
  const paced = GH_WIRE_MODULES.filter((file) => !["repo-slug.mjs", "git-env.mjs"].some((name) => commandName(file).endsWith(commandName(name))));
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
  assert.equal((await import(PACKAGE)).runChild, runChild);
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
