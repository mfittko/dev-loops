import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mts";
import {
  buildAdjacentBundle,
  classifyStripReason,
  extractImportSpecifiers,
  listRepoFiles,
  resolveRelativeImport,
  resolveSafeRepoPath,
} from "../../scripts/github/build-adjacent-bundle.mts";

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

function fileByPath(bundle, p) {
  return bundle.files.find((f) => f.path === p);
}

// ---------------------------------------------------------------------------
// classifyStripReason
// ---------------------------------------------------------------------------

test("classifyStripReason flags lockfiles, generated trees, binary, minified", () => {
  assert.equal(classifyStripReason("bun.lock"), "lockfile");
  assert.equal(classifyStripReason("package-lock.json"), "lockfile");
  assert.equal(classifyStripReason("pnpm-lock.yaml"), "lockfile");
  assert.equal(classifyStripReason(".claude/agents/review.md"), null);
  assert.equal(classifyStripReason("dist/bundle.js"), "generated");
  assert.equal(classifyStripReason("lib/core.js"), null);
  assert.equal(classifyStripReason("scripts/lib/audit-pi-session.mjs"), null);
  assert.equal(classifyStripReason("node_modules/x/index.js"), "generated");
  assert.equal(classifyStripReason("coverage/lcov.info"), "generated");
  assert.equal(classifyStripReason(".git/config"), "generated");
  assert.equal(classifyStripReason("assets/logo.png"), "binary");
  assert.equal(classifyStripReason("public/app.min.js"), "minified");
  assert.equal(classifyStripReason("scripts/github/write-gate-context.mjs"), null);
});

// ---------------------------------------------------------------------------
// extractImportSpecifiers
// ---------------------------------------------------------------------------

test("extractImportSpecifiers captures import/from, bare, dynamic, require", () => {
  const src = [
    'import { a } from "./a.mjs";',
    'import "./side-effect.mjs";',
    'export { b } from "./b.mjs";',
    'const x = await import("./dyn.mjs");',
    'const y = require("./legacy.cjs");',
    'import pkg from "some-package";',
  ].join("\n");
  const specs = extractImportSpecifiers(src);
  assert.deepEqual(specs, [
    "./a.mjs",
    "./b.mjs",
    "some-package",
    "./side-effect.mjs",
    "./dyn.mjs",
    "./legacy.cjs",
  ]);
});

test("extractImportSpecifiers returns empty for non-string / empty", () => {
  assert.deepEqual(extractImportSpecifiers(""), []);
  assert.deepEqual(extractImportSpecifiers(undefined), []);
});

// ---------------------------------------------------------------------------
// resolveRelativeImport
// ---------------------------------------------------------------------------

test("resolveRelativeImport resolves extensions and index files, ignores bare specifiers", () => {
  const existing = new Set(["src/a.mjs", "src/util/index.mjs", "src/b.mjs"]);
  assert.equal(resolveRelativeImport("src/main.mjs", "./a.mjs", existing), "src/a.mjs");
  assert.equal(resolveRelativeImport("src/main.mjs", "./a", existing), "src/a.mjs");
  assert.equal(resolveRelativeImport("src/main.mjs", "./util", existing), "src/util/index.mjs");
  assert.equal(resolveRelativeImport("src/main.mjs", "react", existing), null);
  assert.equal(resolveRelativeImport("src/main.mjs", "../../../etc/passwd", existing), null);
  // A backslash is part of the importing file's name, not a separator.
  assert.equal(resolveRelativeImport("src/a\\b.mjs", "./c.mjs", new Set(["src/c.mjs"])), "src/c.mjs");
});

// ---------------------------------------------------------------------------
// buildAdjacentBundle — adjacency for a changed symbol
// ---------------------------------------------------------------------------

test("buildAdjacentBundle includes imports (out-edges) and importers (in-edges) of a changed file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    await writeFiles(root, {
      "src/changed.mjs": 'import { helper } from "./dep.mjs";\nexport function changed() { return helper(); }\n',
      "src/dep.mjs": "export function helper() { return 1; }\n",
      "src/caller.mjs": 'import { changed } from "./changed.mjs";\nchanged();\n',
      "src/unrelated.mjs": "export const z = 1;\n",
    });

    const bundle = await buildAdjacentBundle({ changedFiles: ["src/changed.mjs"], repoRoot: root });

    const changed = fileByPath(bundle, "src/changed.mjs");
    const dep = fileByPath(bundle, "src/dep.mjs");
    const caller = fileByPath(bundle, "src/caller.mjs");

    assert.ok(changed, "changed file present");
    assert.equal(changed.role, "changed");

    assert.ok(dep, "imported dep present (out-edge)");
    assert.equal(dep.role, "imports");
    assert.deepEqual(dep.relatedTo, ["src/changed.mjs"]);
    assert.deepEqual(Object.keys(dep), ["path", "role", "relatedTo", "bytes"]);
    assert.equal(dep.bytes, Buffer.byteLength("export function helper() { return 1; }\n"));
    assert.ok(!JSON.stringify(bundle).includes("function helper"), "no file contents in the bundle");
    assert.deepEqual(bundle.truncated, []);
    assert.ok(!("maxFileBytes" in bundle));

    assert.ok(caller, "importer present (in-edge)");
    assert.equal(caller.role, "importedBy");
    assert.deepEqual(caller.relatedTo, ["src/changed.mjs"]);

    // Unrelated file is NOT pulled in.
    assert.equal(fileByPath(bundle, "src/unrelated.mjs"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle is deterministic for identical input (sorted, stable)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    await writeFiles(root, {
      "src/a.mjs": 'import "./b.mjs";\nimport "./c.mjs";\n',
      "src/b.mjs": "export const b = 1;\n",
      "src/c.mjs": "export const c = 1;\n",
    });
    const b1 = await buildAdjacentBundle({ changedFiles: ["src/a.mjs"], repoRoot: root });
    const b2 = await buildAdjacentBundle({ changedFiles: ["src/a.mjs"], repoRoot: root });
    assert.equal(JSON.stringify(b1), JSON.stringify(b2));
    // files are sorted by path.
    const paths = b1.files.map((f) => f.path);
    assert.deepEqual(paths, [...paths].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle strips lockfile/generated/binary adjacents WITH a recorded manifest entry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    await writeFiles(root, {
      // changed file is a top-level lockfile (changed dir, so it appears as the
      // changed entry but must be stripped with a reason).
      "package-lock.json": '{"lockfileVersion":3}\n',
    });
    const bundle = await buildAdjacentBundle({ changedFiles: ["package-lock.json"], repoRoot: root });
    assert.equal(fileByPath(bundle, "package-lock.json"), undefined, "lockfile not included as content");
    const entry = bundle.stripped.find((s) => s.path === "package-lock.json");
    assert.ok(entry, "lockfile recorded in stripped manifest");
    assert.equal(entry.reason, "lockfile");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("buildAdjacentBundle strips a binary adjacent (NUL-byte content sniff)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    await writeFiles(root, {
      "src/changed.mjs": 'import "./blob.dat";\n',
      // .dat is not in SOURCE_EXTENSIONS so it won't resolve as an import edge;
      // instead make a changed binary file to exercise the content sniff.
      "data.payload": Buffer.from([0x00, 0x01, 0x02, 0x03]),
    });
    const bundle = await buildAdjacentBundle({ changedFiles: ["data.payload"], repoRoot: root });
    assert.equal(fileByPath(bundle, "data.payload"), undefined);
    const entry = bundle.stripped.find((s) => s.path === "data.payload");
    assert.ok(entry);
    assert.equal(entry.reason, "binary");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle detects a binary whose first NUL is past the first bytes of the file", async () => {
  // Regression: the sniff window covers more than the first bytes, so a binary
  // with text-looking bytes before a NUL is not misclassified as text.
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    const blob = Buffer.concat([Buffer.alloc(5000, 0x61 /* 'a' */), Buffer.from([0x00])]);
    await writeFiles(root, { "late-nul.payload": blob });
    const bundle = await buildAdjacentBundle({ changedFiles: ["late-nul.payload"], repoRoot: root });
    assert.equal(fileByPath(bundle, "late-nul.payload"), undefined);
    const entry = bundle.stripped.find((s) => s.path === "late-nul.payload");
    assert.ok(entry, "binary with a late NUL must be stripped, not included as text");
    assert.equal(entry.reason, "binary");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveSafeRepoPath rejects absolute, parent-escaping, and out-of-root paths", () => {
  const root = "/repo/root";
  assert.equal(resolveSafeRepoPath(root, "src/a.mjs").ok, true);
  assert.equal(resolveSafeRepoPath(root, "/etc/passwd").ok, false);
  assert.equal(resolveSafeRepoPath(root, "../escape.mjs").ok, false);
  assert.equal(resolveSafeRepoPath(root, "src/../../escape.mjs").ok, false);
  assert.equal(resolveSafeRepoPath(root, "..\\escape.mjs").ok, false);
  assert.equal(resolveSafeRepoPath(root, "").ok, false);
});

test("buildAdjacentBundle skips an unsafe changed path and records it in stripped", async () => {
  const sandbox = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  const root = path.join(sandbox, "repo");
  try {
    // Stash a file OUTSIDE the repo root, but inside the sandbox, that an unsafe relPath would reach.
    await writeFiles(root, { "src/kept.mjs": "export const k = 1;\n" });
    await writeFile(path.join(sandbox, "secret.mjs"), "export const SECRET = 1;\n");
    const unsafe = "../secret.mjs";
    const bundle = await buildAdjacentBundle({
      changedFiles: [unsafe, "src/kept.mjs"],
      repoRoot: root,
    });
    // Not read as content, not leaked.
    assert.equal(fileByPath(bundle, unsafe), undefined);
    assert.ok(
      !JSON.stringify(bundle).includes("SECRET"),
      "unsafe out-of-root file content must not leak into the bundle",
    );
    const entry = bundle.stripped.find((s) => s.path === unsafe);
    assert.ok(entry, "unsafe path recorded in stripped manifest");
    assert.equal(entry.reason, "unsafe-path");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle records a deleted changed file as missing, not an error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    await writeFiles(root, { "src/kept.mjs": "export const k = 1;\n" });
    const bundle = await buildAdjacentBundle({ changedFiles: ["src/deleted.mjs", "src/kept.mjs"], repoRoot: root });
    assert.ok(bundle.missing.includes("src/deleted.mjs"));
    assert.ok(fileByPath(bundle, "src/kept.mjs"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("listRepoFiles indexes scripts/lib/ and .claude/ but skips node_modules/ and dist/", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    await writeFiles(root, {
      "scripts/lib/util.mjs": "export const u = 1;\n",
      ".claude/hooks/guard.mjs": "export const g = 1;\n",
      "node_modules/pkg/index.js": "module.exports = 1;\n",
      "dist/out.js": "export const d = 1;\n",
      ".claude/worktrees/x/a.mjs": "export const a = 1;\n",
      ".venv/lib/m.py": "x = 1\n",
    });
    const files = await listRepoFiles(root);
    assert.ok(files.includes("scripts/lib/util.mjs"));
    assert.ok(files.includes(".claude/hooks/guard.mjs"));
    assert.ok(!files.some((f) => f.startsWith("node_modules/") || f.startsWith("dist/")));
    assert.ok(!files.includes(".claude/worktrees/x/a.mjs"));
    assert.ok(!files.some((f) => f.startsWith(".venv/")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle returns empty structures for no changed files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-bundle-"));
  try {
    const bundle = await buildAdjacentBundle({ changedFiles: [], repoRoot: root });
    assert.deepEqual(bundle.files, []);
    assert.deepEqual(bundle.stripped, []);
    assert.deepEqual(bundle.missing, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle strips a changed symlink, a path under a symlinked dir and a dangling symlink", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bundle-symlink-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bundle-outside-"));
  try {
    await writeFile(path.join(outside, "t.mjs"), Buffer.from([0x61, 0x00, 0x62]));
    await writeFile(path.join(outside, "a.mjs"), "export const a = 1;\n");
    await symlink(path.join(outside, "t.mjs"), path.join(root, "link.mjs"));
    await symlink(outside, path.join(root, "dir"));
    await symlink(path.join(outside, "nope.mjs"), path.join(root, "dangling.mjs"));
    const changedFiles = ["link.mjs", "dir/a.mjs", "dangling.mjs"];
    const bundle = await buildAdjacentBundle({ changedFiles, repoRoot: root });
    for (const p of changedFiles) {
      assert.equal(bundle.stripped.find((s) => s.path === p)?.reason, "symlink", p);
      assert.equal(fileByPath(bundle, p), undefined, p);
    }
    assert.deepEqual(bundle.missing, []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("buildAdjacentBundle keeps a regular file reached through a backslash relPath", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bundle-backslash-"));
  try {
    await writeFile(path.join(root, "dir\\a.mjs"), "export const a = 1;\n");
    const bundle = await buildAdjacentBundle({ changedFiles: ["dir\\a.mjs"], repoRoot: root });
    assert.equal(bundle.stripped.length, 0);
    assert.deepEqual(bundle.missing, []);
    assert.equal(bundle.files.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// references pass: files outside the diff that still name a removed identifier
// ---------------------------------------------------------------------------

async function withGitRepo(files, fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-refs-"));
  try {
    await writeFiles(root, files);
    const env = gitEnvNoDirOverrides();
    execFileSync("git", ["init", "-q"], { cwd: root, env });
    execFileSync("git", ["add", "-A"], { cwd: root, env });
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const diffOf = (file, { removed = [], added = [], deleted = false } = {}) => [
  `diff --git a/${file} b/${file}`,
  ...(deleted ? ["deleted file mode 100644"] : []),
  `--- a/${file}`,
  deleted ? "+++ /dev/null" : `+++ b/${file}`,
  `@@ -1,${removed.length} +1,${added.length} @@`,
  ...removed.map((l) => `-${l}`),
  ...added.map((l) => `+${l}`),
  "",
].join("\n");

const refs = (bundle) => bundle.files.filter((f) => f.role === "references").map((f) => [f.path, f.relatedTo]);
const noSpawn = () => { throw new Error("unexpected git spawn"); };

const USER = "app/models/user.rb";
const CTRL = "app/controllers/sessions_controller.rb";

test("references: a removed Ruby method lists the view that still calls it", async () => {
  const view = "app/views/users/show.html.erb";
  await withGitRepo({ [USER]: "class User\nend\n", [view]: "<%= user.full_name %>\n" }, async (root) => {
    const bundle = await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, diffText: diffOf(USER, { removed: ["  def full_name"] }) });
    assert.deepEqual(refs(bundle), [[view, [USER]]]);
    assert.deepEqual(bundle.files.map((f) => f.path), [USER, view], "files stay sorted by path");
  });
});

for (const [name, key] of [["symbol key", ":feature_token"], ["bracket string key", '"feature_token"'], ["single-quoted bracket key", "'feature_token'"]]) {
  test(`references: a removed ${name} lists the layout that still reads it`, async () => {
    const layout = "app/views/layouts/application.html.erb";
    await withGitRepo({ [CTRL]: "class SessionsController\nend\n", [layout]: `<%= session[${key}] %>\n` }, async (root) => {
      const bundle = await buildAdjacentBundle({ changedFiles: [CTRL], repoRoot: root, diffText: diffOf(CTRL, { removed: [`session[${key}] = token`] }) });
      assert.deepEqual(refs(bundle), [[layout, [CTRL]]]);
    });
  });
}

test("references: a deleted .rb file lists the remaining callers", async () => {
  const helper = "app/helpers/badge_helper.rb";
  const view = "app/views/home.html.erb";
  await withGitRepo({ [view]: "<%= badge_for(user) %>\n" }, async (root) => {
    const bundle = await buildAdjacentBundle({ changedFiles: [helper], repoRoot: root, diffText: diffOf(helper, { deleted: true, removed: ["def self.badge_for(user)", "end"] }) });
    assert.deepEqual(refs(bundle), [[view, [helper]]]);
    assert.deepEqual(bundle.missing, [helper]);
  });
});

test("references: a JS-only diff spawns nothing and adds no entry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "adj-refs-"));
  try {
    await writeFiles(root, { "src/a.mjs": "export const z = 1;\n" });
    const bundle = await buildAdjacentBundle({ changedFiles: ["src/a.mjs"], repoRoot: root, runGit: noSpawn, diffText: diffOf("src/a.mjs", { removed: ['export function gone() { return s[:x] ?? s["y"]; }'] }) });
    assert.deepEqual(refs(bundle), []);
    assert.deepEqual(bundle.stripped, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("references: a prose-only diff and a stripped changed file spawn nothing", async () => {
  await withGitRepo({ "x.txt": "x\n" }, async (root) => {
    for (const file of ["docs/a.md", "a.markdown", "a.mdx", "a.txt", "a.rst", "dist/a.rb", "yarn.lock"]) {
      await buildAdjacentBundle({ changedFiles: [file], repoRoot: root, runGit: noSpawn, diffText: diffOf(file, { removed: ["def gone", ":gone"] }) });
    }
  });
});

test("references: colon forms that are no symbol literal extract nothing", async () => {
  await withGitRepo({ "x.txt": "x\n" }, async (root) => {
    await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, runGit: noSpawn, diffText: diffOf(USER, { removed: ["Foo::Bar", "a:b", "x ? y : z", '["not a key"]'] }) });
  });
});

test("references: an operator def or a def on a named receiver extracts nothing", async () => {
  await withGitRepo({ "x.txt": "x\n" }, async (root) => {
    await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, runGit: noSpawn, diffText: diffOf(USER, { removed: ["def self.[](key)", "def self.===(o)", "def Foo.bar"] }) });
  });
});

test("references: a removed `-- x` or added `++ x` line is not read as a file header", async () => {
  await withGitRepo({ "v.erb": "gone\n" }, async (root) => {
    const bundle = await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, diffText: diffOf(USER, { removed: ["-- x", "def gone"], added: ["++ x"] }) });
    assert.deepEqual(refs(bundle), [["v.erb", [USER]]]);
  });
});

for (const [kind, shared] of [
  ["siblings", "export function writeState(x) {\n  return x;\n}\nfunction helper() {}\n"],
  ["importer", "export function writeState(x) {\n  return x;\n}\n"],
]) {
  test(`references: a ${kind} expansion entry that uses up maxFiles sends the hit to stripped with reason cap`, async () => {
    const files = { "src/shared.mjs": shared, "src/use.mjs": 'import { writeState } from "./shared.mjs";\nwriteState(1);\n', "v/a.erb": "gone\n" };
    await withGitRepo(files, async (root) => {
      const sharedDiff = ["diff --git a/src/shared.mjs b/src/shared.mjs", "--- a/src/shared.mjs", "+++ b/src/shared.mjs", "@@ -2,1 +2,1 @@", "-  return old;", "+  return x;", ""].join("\n");
      const bundle = await buildAdjacentBundle({ changedFiles: ["src/shared.mjs", USER], repoRoot: root, diffText: sharedDiff + diffOf(USER, { removed: ["def gone"] }), expansion: { maxFiles: 1 } });
      assert.deepEqual(bundle.expansion.files.map((f) => f.kind), [kind]);
      assert.deepEqual(refs(bundle), []);
      assert.deepEqual(bundle.stripped.map((s) => [s.path, s.reason]), [["v/a.erb", "cap"]]);
    });
  });
}

test("references: an identifier re-added in a code file is dropped, a prose or JS re-add is not", async () => {
  await withGitRepo({ "x.txt": "x\n" }, async (root) => {
    const greps = [];
    const runGit = async (args) => { greps.push(args); return { code: 1, signal: null, stdout: "", stderr: "" }; };
    const removed = diffOf(USER, { removed: ["def full_name?"] });
    const run = (other) => buildAdjacentBundle({ changedFiles: [USER, other], repoRoot: root, runGit, diffText: removed + diffOf(other, { added: ["def full_name"] }) });
    await run("lib/b.rb");
    assert.equal(greps.length, 0);
    for (const other of ["b.md", "b.mjs"]) await run(other);
    assert.equal(greps.length, 2);
    assert.deepEqual(greps[0], ["-c", "grep.fallbackToNoIndex=false", "grep", "-l", "-z", "-w", "-F", "-I", "--no-color", "--no-recurse-submodules", "-e", "full_name", "--"]);
  });
});

test("references: a changed path under a C-quoted diff header is searched and is not listed as a reference to itself", async () => {
  const wide = "app/models/größe.rb";
  const escaped = "app/models/gr\\303\\266\\303\\237e.rb";
  await withGitRepo({ [wide]: "size_of\n", "v.erb": "full_name\n" }, async (root) => {
    const wideDiff = diffOf(wide, { removed: ["def full_name"] }).replaceAll(`a/${wide}`, `"a/${escaped}"`).replaceAll(`b/${wide}`, `"b/${escaped}"`);
    const diffText = wideDiff + diffOf(USER, { removed: ["def size_of"] });
    const bundle = await buildAdjacentBundle({ changedFiles: [wide, USER], repoRoot: root, diffText });
    assert.deepEqual(refs(bundle), [["v.erb", [wide]]]);
  });
});

test("references: hits over maxFiles go to stripped with reason cap", async () => {
  await withGitRepo({ "v/b.erb": "gone\n", "v/a.erb": "gone\n" }, async (root) => {
    const bundle = await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, diffText: diffOf(USER, { removed: ["def gone"] }), expansion: { maxFiles: 1 } });
    assert.deepEqual(refs(bundle), [["v/a.erb", [USER]]]);
    assert.deepEqual(bundle.stripped, [{ path: "v/b.erb", reason: "cap", role: "references", relatedTo: [USER] }]);
  });
});

test("references: expansion entries fill the pool first, a hit over the bytes left is stripped", async () => {
  const shared = "export function writeState(x) {\n  return x;\n}\n";
  const user = 'import { writeState } from "./shared.mjs";\nwriteState(1);\n';
  await withGitRepo({ "src/shared.mjs": shared, "src/use.mjs": user, "v/a.erb": `gone ${"x".repeat(40)}\n` }, async (root) => {
    const sharedDiff = ["diff --git a/src/shared.mjs b/src/shared.mjs", "--- a/src/shared.mjs", "+++ b/src/shared.mjs", "@@ -2,1 +2,1 @@", "-  return old;", "+  return x;", ""].join("\n");
    const diffText = sharedDiff + diffOf(USER, { removed: ["def gone"] });
    const bundle = await buildAdjacentBundle({ changedFiles: ["src/shared.mjs", USER], repoRoot: root, diffText, expansion: { maxBytes: Buffer.byteLength(user) + 10 } });
    assert.deepEqual(bundle.expansion.files.map((f) => f.path), ["src/use.mjs"]);
    assert.deepEqual(refs(bundle), []);
    assert.deepEqual(bundle.stripped.map((s) => [s.path, s.reason]), [["v/a.erb", "cap"]]);
  });
});

test("references: a lockfile hit is stripped, a prose hit is skipped, a vanished hit is missing", async () => {
  await withGitRepo({ "yarn.lock": "gone\n", "docs/notes.md": "gone\n" }, async (root) => {
    const diffText = diffOf(USER, { removed: ["def gone"] });
    const bundle = await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, diffText });
    assert.deepEqual(refs(bundle), []);
    assert.deepEqual(bundle.stripped, [{ path: "yarn.lock", reason: "lockfile", role: "references", relatedTo: [USER] }]);
    const runGit = async () => ({ code: 0, signal: null, stdout: "vanished.erb\0", stderr: "" });
    const gone = await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, diffText, runGit });
    assert.deepEqual(gone.missing, [USER, "vanished.erb"]);
  });
});

test("references: relatedTo lists every source file, sorted", async () => {
  await withGitRepo({ "v.erb": "one two\n" }, async (root) => {
    const diffText = diffOf("b.rb", { removed: ["def two"] }) + diffOf("a.rb", { removed: ["def one"] });
    const bundle = await buildAdjacentBundle({ changedFiles: ["b.rb", "a.rb"], repoRoot: root, diffText });
    assert.deepEqual(refs(bundle), [["v.erb", ["a.rb", "b.rb"]]]);
  });
});

test("references: a cap of 0 spawns nothing", async () => {
  await withGitRepo({ "v.erb": "gone\n" }, async (root) => {
    for (const expansion of [{ maxFiles: 0 }, { maxBytes: 0 }]) {
      const bundle = await buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, expansion, runGit: noSpawn, diffText: diffOf(USER, { removed: ["def gone"] }) });
      assert.deepEqual(refs(bundle), []);
    }
  });
});

test("references: a failed git grep throws", async () => {
  await withGitRepo({ "x.txt": "x\n" }, async (root) => {
    const run = (runGit) => buildAdjacentBundle({ changedFiles: [USER], repoRoot: root, runGit, diffText: diffOf(USER, { removed: ["def gone"] }) });
    await assert.rejects(run(async () => ({ code: 2, signal: null, stdout: "", stderr: "boom" })), /git grep failed: boom/);
    await assert.rejects(run(async () => ({ code: 1, signal: "SIGTERM", stdout: "", stderr: "" })), /git grep failed: SIGTERM/);
    await assert.rejects(run(async () => { throw new Error("spawn ENOENT"); }), /spawn ENOENT/);
  });
});

test("references: a hit that files already holds keeps its single entry", async () => {
  const files = { "src/changed.mjs": "export const a = 1;\n", "src/caller.mjs": 'import "./changed.mjs";\n// gone\n', [USER]: "# gone\n" };
  await withGitRepo(files, async (root) => {
    const bundle = await buildAdjacentBundle({ changedFiles: ["src/changed.mjs", USER], repoRoot: root, diffText: diffOf(USER, { removed: ["def gone"] }) });
    assert.deepEqual(bundle.files.map((f) => [f.path, f.role, f.relatedTo]), [
      [USER, "changed", []],
      ["src/caller.mjs", "importedBy", ["src/changed.mjs"]],
      ["src/changed.mjs", "changed", []],
    ]);
  });
});
