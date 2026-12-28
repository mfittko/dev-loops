import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  analyzeT0,
  classifyFile,
  compileClassifyRules,
  analyzeT1,
  analyzeDiff,
  diffHasSecuritySeam,
  isProsePath,
} from "../src/analysis/diff-analyzer.mts";
import { resolveDynamicAngles } from "../src/analysis/change-classifier.mts";

const DRAFT_ANGLES = [
  "scope", "coverage", "correctness", "ci-guard", "contract-surface",
  "input-validation", "determinism", "no-op", "link-check", "packaging-runtime",
  "state-concurrency", "config-drift", "gate-evidence", "pr-description", "pr-comments",
];

// ---------------------------------------------------------------------------
// classifyFile
// ---------------------------------------------------------------------------

test("classifyFile: docs for .md files", () => {
  assert.equal(classifyFile("docs/foo.md"), "docs");
  assert.equal(classifyFile("README.md"), "docs");
});

test("classifyFile: config for .yml/.yaml/.json", () => {
  assert.equal(classifyFile("package.json"), "config");
  assert.equal(classifyFile(".pi/dev-loop/settings.yaml"), "config");
});

test("classifyFile: test for .test.mjs and test/ paths", () => {
  assert.equal(classifyFile("packages/core/test/foo.test.mjs"), "test");
  assert.equal(classifyFile("test/loop/test.mjs"), "test");
});

test("classifyFile: code for .mjs/.js/.ts", () => {
  assert.equal(classifyFile("src/foo.mjs"), "code");
  assert.equal(classifyFile("scripts/bar.mjs"), "code");
});

test("classifyFile: code for Ruby source (.rb/.rake/Rakefile)", () => {
  assert.equal(classifyFile("tools/report.rb"), "code");
  assert.equal(classifyFile("app/models/user.rb"), "code");
  assert.equal(classifyFile("lib/tasks/cron.rake"), "code");
  assert.equal(classifyFile("Rakefile"), "code");
  assert.equal(classifyFile("db/migrate/20240101_add_col.rb"), "code");
});

test("classifyFile: code for Rails view templates (.erb/.haml/.slim/.jbuilder)", () => {
  assert.equal(classifyFile("app/views/users/show.html.erb"), "code");
  assert.equal(classifyFile("app/views/layouts/app.haml"), "code");
  assert.equal(classifyFile("app/views/posts/index.slim"), "code");
  assert.equal(classifyFile("app/views/api/users.json.jbuilder"), "code");
});

test("classifyFile: test for Ruby specs (spec/, *_spec.rb, *_test.rb)", () => {
  assert.equal(classifyFile("spec/models/user_spec.rb"), "test");
  assert.equal(classifyFile("spec/support/helper.rb"), "test");
  assert.equal(classifyFile("test/models/user_test.rb"), "test");
  assert.equal(classifyFile("app/lib/thing_test.rb"), "test");
});

test("classifyFile: config for Ruby manifests (Gemfile/.gemspec/config.ru)", () => {
  assert.equal(classifyFile("Gemfile"), "config");
  assert.equal(classifyFile("Gemfile.lock"), "config");
  assert.equal(classifyFile("mygem.gemspec"), "config");
  assert.equal(classifyFile("config.ru"), "config");
  // The `.ru` rule is a suffix match, not an exact `config.ru` name: pin a
  // non-root/named rackup so it cannot regress to an exact-name check.
  assert.equal(classifyFile("config/production.ru"), "config");
});


test("classifyFile: code for the broad language table", () => {
  // Layer 1 of agnostic classification: a source file in any common language is
  // code, so a single-language diff prunes angles instead of failing closed.
  for (const path of [
    "svc/job.py", "types/stubs.pyi", "pkg/main.go", "src/lib.rs",
    "src/main/java/App.java", "src/Main.kt", "build/Task.kts",
    "core/Widget.scala", "scripts/tool.sc",
    "src/parser.c", "include/parser.h", "src/engine.cc", "src/engine.cpp",
    "src/engine.cxx", "include/engine.hpp", "include/engine.hh", "include/engine.hxx",
    "Program.cs", "app/Controller.php", "Sources/App/main.swift",
    "lib/app.ex", "lib/mix.exs", "config/init.lua", "lib/main.dart",
    "scripts/deploy.sh", "bin/setup.bash", "bin/run.zsh", "bin/fish.fish",
    "src/app.jsx", "src/app.tsx", "src/util.cjs", "src/util.cts",
  ]) {
    assert.equal(classifyFile(path), "code", path);
  }
});

test("classifyFile: asset wins over test dir outside docs; html in a test dir stays test; docs wins", () => {
  assert.equal(classifyFile("test/fixtures/logo.png"), "asset");
  assert.equal(classifyFile("tests/page.html"), "test");
  assert.equal(classifyFile("docs/x.png"), "docs");
});

test("classifyFile: generic test convention (dir segments + name tokens)", () => {
  // Directory segments.
  assert.equal(classifyFile("tests/unit/foo.py"), "test");
  assert.equal(classifyFile("pkg/specs/bar.go"), "test");
  assert.equal(classifyFile("src/__tests__/Widget.tsx"), "test");
  // Basename tokens across languages.
  assert.equal(classifyFile("pkg/foo_test.go"), "test");
  assert.equal(classifyFile("tests/test_foo.py"), "test");
  assert.equal(classifyFile("src/app.spec.ts"), "test");
  assert.equal(classifyFile("app/user_spec.rb"), "test");
  // The `^test_` basename token classifies on its own, in a NON-test directory
  // (the only other `test_*` case above also sits under a `tests/` segment, so
  // this is what independently exercises the basename alternative).
  assert.equal(classifyFile("scripts/test_helper.py"), "test");
  // A non-test name with a "test"-like substring stays code (no false positive).
  assert.equal(classifyFile("src/latest_state.py"), "code");
  assert.equal(classifyFile("src/contest.py"), "code");
});

test("classifyFile: a docs-tree prose file under a spec/test segment stays docs", () => {
  // Regression guard: the any-depth test-segment scan must not pull a `docs/`
  // prose file into "test". The old rule anchored test dirs at the root
  // (`spec/`, `test/`), so `docs/specs/queue-mode/SPEC.md` was always docs.
  assert.equal(classifyFile("docs/specs/queue-mode/SPEC.md"), "docs");
  assert.equal(classifyFile("docs/tests/plan.md"), "docs");
  // A genuine test file under docs/ (basename token) is still a test — the
  // basename-token signal wins over the docs/ prefix.
  assert.equal(classifyFile("docs/examples/widget.test.mjs"), "test");
  // A root-anchored spec/test dir is unaffected (still test).
  assert.equal(classifyFile("spec/design_notes.md"), "test");
});

test("classifyFile: config for generic manifests + data extensions", () => {
  for (const path of [
    "Cargo.toml", "pyproject.toml", "go.mod", "go.sum", "requirements.txt",
    "composer.json", "pom.xml", "build.gradle", "build.gradle.kts",
    "tox.ini", "setup.cfg", "Dockerfile", "Makefile",
    // Lockfiles classify as config.
    "Cargo.lock", "poetry.lock", "yarn.lock",
  ]) {
    assert.equal(classifyFile(path), "config", path);
  }
});

test("classifyFile: docs for .rst/.adoc/.txt", () => {
  assert.equal(classifyFile("guide/intro.rst"), "docs");
  assert.equal(classifyFile("guide/intro.adoc"), "docs");
  assert.equal(classifyFile("notes/todo.txt"), "docs");
  // requirements.txt is a manifest, not prose — config wins over the .txt docs rule.
  assert.equal(classifyFile("requirements.txt"), "config");
});

test("classifyFile: ci for .github/ paths", () => {
  assert.equal(classifyFile(".github/workflows/verify.yml"), "ci");
});

test("classifyFile: code/config/test extension under docs/ wins over docs prefix", () => {
  assert.equal(classifyFile("docs/example.mjs"), "code");
  assert.equal(classifyFile("docs/fixture.json"), "config");
  assert.equal(classifyFile("docs/x.test.mjs"), "test");
});

test("classifyFile: prose extensions under docs/ stay docs", () => {
  assert.equal(classifyFile("docs/foo.md"), "docs");
  assert.equal(classifyFile("docs/foo.html"), "docs");
  assert.equal(classifyFile("docs/foo.css"), "docs");
});

test("classifyFile: unknown for unrecognized", () => {
  assert.equal(classifyFile(".ruby-version"), "unknown");
  assert.equal(classifyFile("vendor/blob.bin"), "unknown");
});

test("classifyFile: web source is code outside docs/, case-insensitively", () => {
  for (const p of ["site/index.html", "site/page.htm", "site/a.css", "app/a.scss", "app/a.sass", "app/a.less", "site/A.HTML"]) {
    assert.equal(classifyFile(p), "code", p);
  }
  assert.equal(classifyFile("docs/foo.css"), "docs");
  assert.equal(classifyFile("docs/foo.html"), "docs");
});

test("classifyFile: images and fonts are assets outside docs/", () => {
  for (const ext of ["svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "woff", "woff2", "ttf", "otf", "eot"]) {
    assert.equal(classifyFile(`assets/x.${ext}`), "asset", ext);
  }
  assert.equal(classifyFile("docs/img/x.png"), "docs");
});

test("classifyFile: rules take precedence path, then extension, then built-ins", () => {
  const rules = compileClassifyRules({
    extensions: { code: [".vue", ".SVELTE"], asset: [".png"], docs: [".css"] },
    paths: [
      { pattern: "site/assets/**", kind: "asset" },
      { pattern: "site/**", kind: "docs" },
      { pattern: "app/generated/*.vue", kind: "config" },
    ],
  });
  assert.equal(classifyFile("src/App.vue", rules), "code");
  assert.equal(classifyFile("src/App.Svelte", rules), "code");
  assert.equal(classifyFile("site/assets/x.vue", rules), "asset");
  assert.equal(classifyFile("site/other.vue", rules), "docs");
  assert.equal(classifyFile("app/generated/a.vue", rules), "config");
  assert.equal(classifyFile("src/a.css", rules), "docs");
  assert.equal(classifyFile("src/a.png", rules), "asset");
  assert.equal(classifyFile("src/a.mjs", rules), "code");
  assert.equal(classifyFile("Site/assets/x.bin", rules), "unknown");
  assert.equal(classifyFile("Site/other.vue", rules), "code");
});

test("classifyFile: .github and dev-loop config sources ignore rules", () => {
  const rules = compileClassifyRules({
    extensions: { asset: [".svg", ".yml"] },
    paths: [{ pattern: "**", kind: "code" }],
  });
  assert.equal(classifyFile(".github/x.svg", rules), "ci");
  assert.equal(classifyFile(".github/workflows/v.yml", rules), "ci");
  assert.equal(classifyFile(".devloops", rules), "config");
  assert.equal(classifyFile(".devloops.yaml", rules), "config");
  assert.equal(classifyFile(".pi/dev-loop/settings.yaml", rules), "config");
  assert.equal(classifyFile("packages/core/src/config/extension-defaults.yaml", rules), "config");
});

test("classifyFile: a literal backslash in a name is no directory separator", () => {
  const rules = compileClassifyRules({ paths: [{ pattern: "site/**", kind: "docs" }] });
  for (const [name, kind] of [["docs/run", "docs"], ["test/run", "test"], [".github/run", "ci"], ["site/run", "docs"]]) {
    assert.equal(classifyFile(name, rules), kind, name);
  }
  for (const name of ["docs\\run", "test\\run", ".github\\run", "site\\run"]) {
    assert.equal(classifyFile(name, rules), "unknown", name);
  }
  assert.equal(classifyFile("scripts/back\\slash.mjs", rules), "code");

  const codeDocs = compileClassifyRules({ paths: [{ pattern: "docs/app/**", kind: "code" }] });
  for (const name of ["docs/app/a.html", "docs/app/a\\b.html"]) {
    assert.equal(classifyFile(name, codeDocs), "code", name);
  }
  assert.equal(classifyFile("docs\\app\\run", codeDocs), "unknown");
});

test("compileClassifyRules: empty or missing config yields no rules", () => {
  assert.equal(compileClassifyRules(undefined), null);
  assert.equal(compileClassifyRules({}), null);
  assert.equal(compileClassifyRules({ extensions: {}, paths: [] }), null);
});

test("analyzeDiff: an asset-only diff yields no change category", () => {
  const analysis = analyzeDiff({ nameStatusOutput: "M\tassets/logo.svg\nA\tassets/x.png\n", diffOutput: "" });
  assert.deepEqual(analysis.t1.changeCategories, []);
});

test("analyzeDiff: rules reclassify a custom extension as code", () => {
  const nameStatusOutput = "M\tsrc/App.vue\n";
  assert.deepEqual(analyzeDiff({ nameStatusOutput, diffOutput: "" }).t1.changeCategories, []);
  const rules = compileClassifyRules({ extensions: { code: [".vue"] } });
  assert.deepEqual(analyzeDiff({ nameStatusOutput, diffOutput: "", rules }).t1.changeCategories, ["LOGIC_CHANGE"]);
});

test("analyzeDiff: rules-mapped code file keeps the security seam", () => {
  const nameStatusOutput = "M\tsrc/App.vue\n";
  const diffOutput = "--- a/src/App.vue\n+++ b/src/App.vue\n@@ -1,1 +1,2 @@\n+child_process.exec(x);\n";
  const rules = compileClassifyRules({ extensions: { code: [".vue"] } });
  assert.ok(analyzeDiff({ nameStatusOutput, diffOutput, rules }).t1.changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
  assert.ok(!analyzeDiff({ nameStatusOutput, diffOutput }).t1.changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
});

test("classifyFile: docs for .markdown files", () => {
  assert.equal(classifyFile("docs/guide.markdown"), "docs");
  assert.equal(classifyFile("CHANGELOG.markdown"), "docs");
});

// #1442 (ADR 0041 prose half): prose-surface detection for the deslop angle.
// ---------------------------------------------------------------------------

test("isProsePath: prose surface — articles, presentations, README*, narrative docs/*.md", () => {
  assert.equal(isProsePath("docs/articles/introducing-dev-loops.md"), true);
  assert.equal(isProsePath("docs/articles/how-dev-loops-decided-itself.html"), true);
  assert.equal(isProsePath("docs/presentations/state-graph-surface-presentation.md"), true);
  assert.equal(isProsePath("README.md"), true);
  assert.equal(isProsePath("README-hi.md"), true);
  assert.equal(isProsePath("docs/index.md"), true);
  assert.equal(isProsePath("docs/migrating-to-dev-loops.md"), true);
});

test("isProsePath: NOT prose — skills/docs contracts, nested docs, code, config, other docs", () => {
  assert.equal(isProsePath("skills/docs/ab-contrast-deslop-step.md"), false);
  assert.equal(isProsePath("skills/docs/worktree-guidance.md"), false);
  // #1442 review finding: the skills/docs/** exemption must hold for README-named
  // contracts too (the README basename rule is the only path that could classify
  // a skills/docs file as prose).
  assert.equal(isProsePath("skills/docs/README.md"), false);
  assert.equal(isProsePath("skills/docs/README-styleguide.md"), false);
  assert.equal(isProsePath(".claude/skills/docs/README.md"), false);
  // Nested under docs/ (not a direct-child narrative doc, not articles/presentations)
  assert.equal(isProsePath("docs/specs/foo.md"), false);
  assert.equal(isProsePath("docs/decisions/0001.md"), false);
  // Top-level non-README docs are NOT prose (root-level changelog)
  assert.equal(isProsePath("CHANGELOG.md"), false);
  assert.equal(isProsePath("CHANGELOG.markdown"), false);
  // Unclassifiable / non-docs
  assert.equal(isProsePath("src/foo.mjs"), false);
  assert.equal(isProsePath(".devloops"), false);
  assert.equal(isProsePath("assets/logo.png"), false);
});

// #1442: prose diffs arm PROSE_PRESENT → deslop; non-prose diffs do not.
test("analyzeDiff: prose diff → PROSE_PRESENT category", () => {
  const r = analyzeDiff({ nameStatusOutput: "M\tdocs/articles/foo.md" });
  assert.ok(r.t1.changeCategories.includes("PROSE_PRESENT"));
  const r2 = analyzeDiff({ nameStatusOutput: "M\tREADME.md" });
  assert.ok(r2.t1.changeCategories.includes("PROSE_PRESENT"));
});

test("analyzeDiff: mixed code+prose diff keeps PROSE_PRESENT alongside LOGIC_CHANGE", () => {
  const r = analyzeDiff({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tdocs/articles/foo.md",
    diffOutput: "@@ -1,1 +1,1 @@\n+export const x = 1;\n",
  });
  assert.ok(r.t1.changeCategories.includes("LOGIC_CHANGE"));
  assert.ok(r.t1.changeCategories.includes("PROSE_PRESENT"));
});

// AC #5 (issue #1938 Gap 1): a pure Ruby view/spec/manifest diff must yield a
// non-empty change-category set so resolveDynamicAngles PRUNES instead of
// falling back to the full angle pool. Before Ruby classification, these files
// all classified `unknown`, no category armed, and pruning fell back to all.
test("analyzeDiff + resolveDynamicAngles: a pure Ruby diff prunes instead of falling back to the full pool", () => {
  const r = analyzeDiff({
    nameStatusOutput: "M\tapp/views/users/show.html.erb\nM\tspec/models/user_spec.rb\nM\tGemfile",
    diffOutput: "@@ -1,1 +1,1 @@\n+<%= user.name %>\n",
  });
  assert.ok(r.t1.changeCategories.length > 0, "pure Ruby diff yields a non-empty change-category set");
  assert.equal(r.ambiguous, false, "a classifiable Ruby diff is not ambiguous");
  const resolved = resolveDynamicAngles({
    configuredAngles: DRAFT_ANGLES,
    changeCategories: r.t1.changeCategories,
    ambiguous: r.ambiguous,
    anglePool: DRAFT_ANGLES,
  });
  assert.ok(resolved.skippedAngles.length > 0, "pruning skipped at least one angle");
});

test("analyzeDiff: non-prose docs diff (skills/docs) does NOT get PROSE_PRESENT", () => {
  const r = analyzeDiff({ nameStatusOutput: "M\tskills/docs/worktree-guidance.md" });
  assert.ok(r.t1.changeCategories.includes("DOCS_ONLY"));
  assert.ok(!r.t1.changeCategories.includes("PROSE_PRESENT"), "skills/docs is exempt from deslop");
});

// #1442 review finding: a pure deletion (`D` row) has no prose content for the
// deslop reviewer to strip — it must NOT arm PROSE_PRESENT / deslop.
test("analyzeDiff: a pure deletion of a prose file does NOT arm PROSE_PRESENT", () => {
  const r = analyzeDiff({ nameStatusOutput: "D\tdocs/articles/retired-article.md" });
  assert.ok(!r.t1.changeCategories.includes("PROSE_PRESENT"), "deletion-only prose diff must not select deslop");
  assert.ok(r.t1.changeCategories.includes("DOCS_ONLY"), "a deleted docs file is still a docs change");
});

test("isProsePath: NOT prose — non-string / empty argument fails closed", () => {
  assert.equal(isProsePath(null), false);
  assert.equal(isProsePath(undefined), false);
  assert.equal(isProsePath(""), false);
  assert.equal(isProsePath(42), false);
});

test("analyzeDiff: a pure R100 rename of a prose file does NOT arm PROSE_PRESENT", () => {
  const r = analyzeDiff({ nameStatusOutput: "R100\tdocs/articles/old.md\tdocs/articles/new.md" });
  assert.ok(!r.t1.changeCategories.includes("PROSE_PRESENT"), "pure R100 rename (no content change) must not select deslop");
});

test("analyzeDiff: a content-carrying rename (R<100) of a prose file arms PROSE_PRESENT", () => {
  const r = analyzeDiff({ nameStatusOutput: "R090\tdocs/articles/old.md\tdocs/articles/new.md" });
  assert.ok(r.t1.changeCategories.includes("PROSE_PRESENT"), "a below-100 rename carries content and must arm deslop");
});

test("analyzeDiff: a deleted prose file among added/modified files does not block prose arming from the live ones", () => {
  const r = analyzeDiff({ nameStatusOutput: "D\tdocs/articles/old.md\nM\tdocs/articles/new.md" });
  assert.ok(r.t1.changeCategories.includes("PROSE_PRESENT"), "live modified prose file still arms deslop");
});

test("classifyFile: config for allowlisted extensionless dotfiles", () => {
  assert.equal(classifyFile(".devloops"), "config");
  // Runtime-version dotfiles stay unknown (fail-closed): a .nvmrc bump must
  // re-run ci-guard/determinism, not carry their stale clean verdicts.
  assert.equal(classifyFile(".nvmrc"), "unknown");
  assert.equal(classifyFile(".ruby-version"), "unknown");
  assert.equal(classifyFile("packages/core/.nvmrc"), "unknown");
});

test("classifyFile: unrecognized extensionless dotfile stays unknown (no content sniffing)", () => {
  assert.equal(classifyFile(".env"), "unknown");
});

// ---------------------------------------------------------------------------
// analyzeT0
// ---------------------------------------------------------------------------

test("analyzeT0: empty input", () => {
  const result = analyzeT0("");
  assert.deepEqual(result.files, []);
  assert.equal(result.renameOnly, false);
  assert.equal(result.allDocs, false);
});

test("analyzeT0: a name-status line without a tab is skipped, not thrown on", () => {
  const result = analyzeT0("garbage-line\nM\tsrc/foo.mjs");
  assert.deepEqual(result.files, ["src/foo.mjs"]);
  assert.deepEqual(analyzeT0("garbage-line").files, []);
  assert.equal(analyzeT0("garbage-line").allDocs, false);
  assert.equal(analyzeT0("garbage-line").renameOnly, false);
});

test("diffHasSecuritySeam: a `+++ x` line inside a hunk is content and keeps the current file", () => {
  const diff =
    "diff --git a/scripts/loop/driver.mjs b/scripts/loop/driver.mjs\n" +
    "--- a/scripts/loop/driver.mjs\n" +
    "+++ b/scripts/loop/driver.mjs\n" +
    "@@ -1,1 +1,3 @@\n const y = 1;\n+++ x\n+  await page.goto(appUrl);\n";
  assert.equal(diffHasSecuritySeam(diff), true);
});

test("analyzeT0: single modified file", () => {
  const result = analyzeT0("M\tsrc/foo.mjs");
  assert.deepEqual(result.files, ["src/foo.mjs"]);
  assert.equal(result.renameOnly, false);
});

test("analyzeT0: rename-only diff", () => {
  const result = analyzeT0("R100\told.mjs\tnew.mjs\nR100\tsrc/a.ts\tsrc/b.ts");
  assert.equal(result.renameOnly, true);
  assert.equal(result.files.length, 2);
});

test("analyzeT0: all-docs diff", () => {
  const result = analyzeT0("M\tdocs/guide.md\nM\tREADME.md\nA\tdocs/api.md");
  assert.equal(result.allDocs, true);
});

test("analyzeT0: handles Windows paths", () => {
  const result = analyzeT0("M\tsrc\\foo.mjs");
  assert.deepEqual(result.files, ["src/foo.mjs"]);
});

// ---------------------------------------------------------------------------
// analyzeT1
// ---------------------------------------------------------------------------

test("analyzeT1: detects logic change from code additions", () => {
  const t0 = { files: ["src/foo.mjs"], extensions: [".mjs"], directories: ["src"], renameOnly: false, allDocs: false };
  const diff = "@@ -1,3 +1,5 @@\n import x from 'y';\n+const foo = 42;\n+export { foo };\n";
  const result = analyzeT1(diff, t0);
  assert.ok(result.changeCategories.includes("LOGIC_CHANGE"));
  assert.equal(result.hunkCount, 1);
});

// #1336: security-sensitive seam detection.
const codeT0 = { files: ["scripts/loop/x.mjs"], extensions: [".mjs"], directories: ["scripts/loop"], renameOnly: false, allDocs: false };

test("analyzeT1: browser-automation seam yields SECURITY_SENSITIVE_SEAM", () => {
  const diff = "@@ -1,2 +1,3 @@\n const y = 1;\n+  await page.goto(appUrl);\n";
  const result = analyzeT1(diff, codeT0);
  assert.ok(result.changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
});

test("analyzeT1: child_process/exec seam yields SECURITY_SENSITIVE_SEAM", () => {
  const diff = "@@ -1,2 +1,3 @@\n const y = 1;\n+  const out = execSync(`git log ${ref}`);\n";
  const result = analyzeT1(diff, codeT0);
  assert.ok(result.changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
});

test("analyzeT1: untrusted fetch + destructive rm seams yield SECURITY_SENSITIVE_SEAM", () => {
  for (const line of ["+  const r = await fetch(url);", "+  await rm(dir, { recursive: true });", "+  await page.setInputFiles(sel, localPath);"]) {
    const diff = `@@ -1,2 +1,3 @@\n const y = 1;\n${line}\n`;
    assert.ok(analyzeT1(diff, codeT0).changeCategories.includes("SECURITY_SENSITIVE_SEAM"), `expected seam for: ${line}`);
  }
});

test("analyzeT1: ordinary logic change (no dangerous primitive) is NOT a seam", () => {
  const diff = "@@ -1,3 +1,5 @@\n import x from 'y';\n+const total = a + b;\n+export { total };\n";
  const result = analyzeT1(diff, codeT0);
  assert.ok(result.changeCategories.includes("LOGIC_CHANGE"));
  assert.ok(!result.changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
});

test("seam: a comment/doc line that merely names a primitive is NOT a seam (gated on !isNonLogicLine)", () => {
  // #1336 fix: no over-triggering on prose/comment mentions of a primitive.
  assert.ok(!analyzeT1("@@ -1,1 +1,2 @@\n const y = 1;\n+// spawn( a child_process here\n", codeT0).changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
  assert.ok(!analyzeT1("@@ -1,1 +1,2 @@\n const y = 1;\n+ * documents fetch( behavior\n", codeT0).changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
});

test("analyzeDiff: PURE-CODE seam diff (no test/doc/config file) still triggers SECURITY_SENSITIVE_SEAM", () => {
  // #1336 fix: the most concentrated case (editing a browser/exec driver with no
  // mixed surface) previously skipped analyzeT1 entirely and missed the seam.
  const result = analyzeDiff({
    nameStatusOutput: "M\tscripts/loop/driver.mjs",
    diffOutput: "@@ -1,2 +1,3 @@\n const y = 1;\n+  await page.goto(appUrl);\n",
  });
  assert.equal(result.t0.files.length, 1);
  assert.ok(result.t1.changeCategories.includes("SECURITY_SENSITIVE_SEAM"), "pure-code seam must be detected");
});

test("analyzeDiff: pure-code NON-seam diff does not get SECURITY_SENSITIVE_SEAM", () => {
  const result = analyzeDiff({
    nameStatusOutput: "M\tscripts/loop/driver.mjs",
    diffOutput: "@@ -1,2 +1,3 @@\n const y = 1;\n+  const total = a + b;\n",
  });
  assert.ok(!result.t1.changeCategories.includes("SECURITY_SENSITIVE_SEAM"));
});

test("seam: a config/docs FILE hunk naming a primitive is NOT a seam; a code file IS (file-gated via diff headers)", () => {
  // #1336: a real git diff carries `+++ b/<path>` headers; only code files can
  // carry an executable seam. A yaml persona line with `shell: true` must not flag.
  const yamlSeamMention =
    "diff --git a/packages/core/src/config/extension-defaults.yaml b/packages/core/src/config/extension-defaults.yaml\n" +
    "--- a/packages/core/src/config/extension-defaults.yaml\n" +
    "+++ b/packages/core/src/config/extension-defaults.yaml\n" +
    "@@ -1,1 +1,2 @@\n prompt: review\n+      prompt: no shell: true and no child_process here\n";
  assert.equal(diffHasSecuritySeam(yamlSeamMention), false, "config/docs mention must not flag a seam");

  const codeSeam =
    "diff --git a/scripts/loop/driver.mjs b/scripts/loop/driver.mjs\n" +
    "--- a/scripts/loop/driver.mjs\n" +
    "+++ b/scripts/loop/driver.mjs\n" +
    "@@ -1,1 +1,2 @@\n const y = 1;\n+  await page.goto(appUrl);\n";
  assert.equal(diffHasSecuritySeam(codeSeam), true, "code-file seam must flag");
});

test("analyzeT1: logic change from import-only diff (imports ARE logic)", () => {
  const t0 = { files: ["src/foo.mjs"], extensions: [".mjs"], directories: ["src"], renameOnly: false, allDocs: false };
  const diff = "@@ -1,1 +1,1 @@\n-import x from 'y';\n+import z from 'y';\n";
  const result = analyzeT1(diff, t0);
  assert.ok(result.changeCategories.includes("LOGIC_CHANGE"));
});

test("analyzeT1: renames with no content change", () => {
  const t0 = { files: ["src/bar.mjs"], extensions: [".mjs"], directories: ["src"], renameOnly: true, allDocs: false };
  const result = analyzeT1("", t0);
  assert.ok(result.changeCategories.includes("RENAME_ONLY"));
});

test("analyzeT1: docs-only from T0", () => {
  const t0 = { files: ["docs/x.md"], extensions: [".md"], directories: ["docs"], renameOnly: false, allDocs: true };
  const result = analyzeT1("", t0);
  assert.ok(result.changeCategories.includes("DOCS_ONLY"));
});

test("analyzeT1: config-only from T0", () => {
  const t0 = { files: ["package.json", ".pi/dev-loop/settings.yaml"], extensions: [".json", ".yaml"], directories: [".pi"], renameOnly: false, allDocs: false };
  const result = analyzeT1("", t0);
  assert.ok(result.changeCategories.includes("CONFIG_ONLY"));
});

test("analyzeT1: tracks line stats", () => {
  const t0 = { files: ["src/foo.mjs"], extensions: [".mjs"], directories: ["src"], renameOnly: false, allDocs: false };
  const diff = "@@ -1,2 +1,3 @@\n-old\n+new\n+extra\n";
  const result = analyzeT1(diff, t0);
  assert.equal(result.lineStats.added, 2);
  assert.equal(result.lineStats.deleted, 1);
});
test("analyzeT1: counts changed lines whose content starts with -- or ++", () => {
  const t0 = { files: ["docs/usage.md"], extensions: [".md"], directories: ["docs"], renameOnly: false, allDocs: true };
  // A removed line reading "--repo <owner/name>" renders as "---repo ..." in
  // the diff; a prefix-based file-header exclusion would drop it from the
  // deleted count (and the symmetric "+++..." case from the added count).
  const diff = [
    "diff --git a/docs/usage.md b/docs/usage.md",
    "index 1111111..2222222 100644",
    "--- a/docs/usage.md",
    "+++ b/docs/usage.md",
    "@@ -1,5 +1,2 @@",
    "---repo <owner/name>",
    "---pr <number>",
    "---",
    "-plain removed",
    "+++keep <flag>",
    "+plain added",
    "",
  ].join("\n");
  const result = analyzeT1(diff, t0);
  assert.equal(result.lineStats.deleted, 4);
  assert.equal(result.lineStats.added, 2);
});

test("analyzeT1: file header lines between two files' hunks are not counted", () => {
  const t0 = { files: ["a.md", "b.md"], extensions: [".md"], directories: ["."], renameOnly: false, allDocs: true };
  const diff = [
    "diff --git a/a.md b/a.md",
    "index 1111111..2222222 100644",
    "--- a/a.md",
    "+++ b/a.md",
    "@@ -1 +1 @@",
    "-old-a",
    "+new-a",
    "diff --git a/b.md b/b.md",
    "index 3333333..4444444 100644",
    "--- a/b.md",
    "+++ b/b.md",
    "@@ -1 +1 @@",
    "-old-b",
    "+new-b",
    "",
  ].join("\n");
  const result = analyzeT1(diff, t0);
  assert.equal(result.lineStats.deleted, 2);
  assert.equal(result.lineStats.added, 2);
});

test("analyzeT1: detects COMMENT_ONLY from comment-only diff", () => {
  const t0 = { files: ["src/foo.mjs"], extensions: [".mjs"], directories: ["src"], renameOnly: false, allDocs: false };
  const diff = "@@ -1,3 +1,3 @@\n-// old comment\n+// new comment\n";
  const result = analyzeT1(diff, t0);
  assert.ok(result.changeCategories.includes("COMMENT_ONLY"));
  assert.ok(result.hunkCount > 0);
});


// ---------------------------------------------------------------------------
// analyzeDiff (combined)
// ---------------------------------------------------------------------------

test("analyzeDiff: T0 unambiguous → no T1, not ambiguous", () => {
  const result = analyzeDiff({ nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" });
  assert.ok(result.t0.allDocs);
  // #1442: both paths are on the prose surface, so PROSE_PRESENT arms the deslop angle.
  assert.deepEqual(result.t1.changeCategories, ["DOCS_ONLY", "PROSE_PRESENT"]);
  assert.equal(result.ambiguous, false);
});

test("analyzeDiff: a docs/-hosted code file in a mixed diff is NOT docs-only", () => {
  // allDocs must track classifyFile: a code file under docs/ keeps the code
  // review surface even alongside a real prose doc — not suppressed as DOCS_ONLY.
  const result = analyzeDiff({
    nameStatusOutput: "M\tdocs/example.mjs\nM\tdocs/guide.md",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = 1;\n",
  });
  assert.equal(result.t0.allDocs, false);
  assert.ok(!(result.t1.changeCategories.length === 1 && result.t1.changeCategories[0] === "DOCS_ONLY"));
});

test("analyzeDiff: T0 ambiguous with diff + logic change → classified, not ambiguous", () => {
  const result = analyzeDiff({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tdocs/bar.md",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = 1;\n",
  });
  assert.ok(result.t1 !== null);
  assert.ok(result.t1.changeCategories.includes("LOGIC_CHANGE"));
  assert.equal(result.ambiguous, false); // LOGIC_CHANGE is now a classified category
  // A mixed diff WITH a full-diff capture has its hunk evidence — the separate
  // evidence-availability signal (which keys the size gate's unwaivable block)
  // stays false.
  assert.equal(result.fullDiffMissing, false);
});

test("analyzeDiff: T0 ambiguous with diff + no classifiable change → ambiguous", () => {
  // Mixed file categories (code + unknown asset) with a context-only hunk (no
  // added/deleted lines) yields no category → genuinely unclassifiable → fallback.
  const result = analyzeDiff({
    nameStatusOutput: "M\tsrc/foo.mjs\nM\tassets/logo.png",
    diffOutput: "@@ -1,1 +1,1 @@\n unchanged context line\n",
  });
  assert.deepEqual(result.t1.changeCategories, []);
  assert.equal(result.ambiguous, true);
});

test("analyzeDiff: hunk-less mixed code+docs diff infers the T0 surfaces and code core", () => {
  const result = analyzeDiff({ nameStatusOutput: "M\tsrc/foo.mjs\nM\tdocs/specs/bar.md" });
  assert.deepEqual(result.t1.changeCategories, ["DOCS_ONLY", "LOGIC_CHANGE"]);
  assert.equal(result.ambiguous, false);
  // The angle classifier stays confident (from T0 surfaces), but the mixed diff
  // had no full-diff capture to analyze: the separate evidence-availability
  // signal records that, so the size gate's unwaivable fail-closed block still
  // fires rather than silently downgrading to pass.
  assert.equal(result.fullDiffMissing, true);
});

test("analyzeDiff: whitespace-only full-diff capture takes the fail-closed path", () => {
  // A whitespace-only diffOutput is truthy, so a falsy test would run T1 with no
  // hunks and leave fullDiffMissing false — silently downgrading the size gate's
  // unwaivable block. The trimmed predicate must make it behave EXACTLY like an
  // absent/empty capture: T1 skipped, fullDiffMissing true. This contrasts with a
  // genuinely non-empty capture, which has its hunk evidence and stays false.
  const nameStatusOutput = "M\tsrc/foo.mjs\nM\tdocs/specs/bar.md";

  const ws = analyzeDiff({ nameStatusOutput, diffOutput: "   \n" });
  assert.equal(ws.fullDiffMissing, true, "whitespace-only capture is missing diff evidence");
  // The T0 surface fallback still classifies (see the hunk-less case above), so
  // the angle classifier stays confident while the evidence flag fails closed.
  assert.equal(ws.ambiguous, false);
  assert.deepEqual(ws.t1.changeCategories, ["DOCS_ONLY", "LOGIC_CHANGE"]);

  const real = analyzeDiff({
    nameStatusOutput,
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = 1;\n",
  });
  assert.equal(real.fullDiffMissing, false, "a non-empty capture has its hunk evidence");
});

test("analyzeDiff: hunk-less mixed code+prose keeps prose and the code-review core", () => {
  // Without diffOutput the hunk-level T1 never runs. T0 presence inference
  // retains both the peripheral prose lenses and LOGIC_CHANGE, so best-effort
  // selection cannot drop the code surface or widen to the full pool.
  const r = analyzeDiff({ nameStatusOutput: "M\tsrc/foo.mjs\nM\tdocs/articles/bar.md" });
  assert.deepEqual(r.t1.changeCategories, ["DOCS_ONLY", "PROSE_PRESENT", "LOGIC_CHANGE"]);
  assert.equal(r.ambiguous, false);

  const dyn = resolveDynamicAngles({
    configuredAngles: DRAFT_ANGLES,
    changeCategories: r.t1.changeCategories,
    ambiguous: r.ambiguous,
  });
  for (const angle of ["correctness", "coverage", "determinism", "contract-surface", "link-check"]) {
    assert.ok(dyn.recommendedAngles.includes(angle), `expected ${angle} in hunk-less mixed subset`);
  }
  assert.ok(dyn.recommendedAngles.length < DRAFT_ANGLES.length);
});

test("analyzeDiff: rename-only → unambiguous", () => {
  const result = analyzeDiff({ nameStatusOutput: "R100\told.mjs\tnew.mjs" });
  assert.ok(result.t0.renameOnly);
  assert.equal(result.ambiguous, false);
});

test("analyzeDiff: pure code-only diff → LOGIC_CHANGE (not ambiguous, not fallback)", () => {
  // AC-1: a code-only change (touches no CI/packaging/docs/config surfaces) must
  // classify as LOGIC_CHANGE. An all-code diff has a single file category so
  // hunk-level T1 never runs — inferCategoriesFromT0 must still classify it.
  const result = analyzeDiff({
    nameStatusOutput: "M\tpackages/core/src/foo.mjs\nM\tpackages/core/src/bar.mjs",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = doThing();\n",
  });
  assert.deepEqual(result.t1.changeCategories, ["LOGIC_CHANGE"]);
  assert.equal(result.ambiguous, false);
});

test("analyzeDiff → resolveDynamicAngles: pure code-only resolves to core subset, not the full pool", () => {
  // End-to-end AC-1: the real analyzeDiff → resolveDynamicAngles path for a
  // pure-code diff must NOT fall back to all angles.
  const result = analyzeDiff({
    nameStatusOutput: "M\tpackages/core/src/foo.mjs",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = doThing();\n",
  });
  const dyn = resolveDynamicAngles({
    configuredAngles: DRAFT_ANGLES,
    changeCategories: result.t1.changeCategories,
    ambiguous: result.ambiguous,
  });
  for (const a of ["scope", "correctness", "coverage", "determinism", "contract-surface", "gate-evidence"]) {
    assert.ok(dyn.recommendedAngles.includes(a), `expected ${a} in core subset`);
  }
  assert.ok(dyn.recommendedAngles.length < DRAFT_ANGLES.length, `must be narrower than the full pool of ${DRAFT_ANGLES.length}`);
});

test("analyzeDiff: single code file with NO diffOutput still classifies LOGIC_CHANGE", () => {
  // The gate resolver may only have name-status. A code-only name-status must
  // still classify LOGIC_CHANGE rather than falling back to all angles.
  const result = analyzeDiff({ nameStatusOutput: "M\tpackages/core/src/foo.mjs" });
  assert.deepEqual(result.t1.changeCategories, ["LOGIC_CHANGE"]);
  assert.equal(result.ambiguous, false);
});

test("analyzeDiff: rename-only code file does NOT get LOGIC_CHANGE", () => {
  // Guard against over-classifying: a rename of a .mjs file is RENAME_ONLY, not
  // LOGIC_CHANGE, even though the file classifies as code.
  const result = analyzeDiff({ nameStatusOutput: "R100\tsrc/old.mjs\tsrc/new.mjs" });
  assert.deepEqual(result.t1.changeCategories, ["RENAME_ONLY"]);
});

// ---------------------------------------------------------------------------
// Mixed-diff category unions (AC line 30: mixed logic+CI → core ∪ ci-guard)
// ---------------------------------------------------------------------------

test("analyzeDiff: mixed code+workflow diff unions CI_ONLY (presence, not exclusivity)", () => {
  // The exclusive _ONLY checks never fire on a mixed diff (some files are code),
  // so a code+workflow diff must still union the CI surface by presence.
  const result = analyzeDiff({
    nameStatusOutput: "M\tpackages/core/src/foo.mjs\nM\t.github/workflows/verify.yml",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = doThing();\n",
  });
  assert.ok(result.t1.changeCategories.includes("LOGIC_CHANGE"));
  assert.ok(result.t1.changeCategories.includes("CI_ONLY"));
  assert.equal(result.ambiguous, false);
});

test("analyzeDiff → resolveDynamicAngles: mixed logic+CI resolves to core ∪ ci-guard (AC line 30)", () => {
  const result = analyzeDiff({
    nameStatusOutput: "M\tpackages/core/src/foo.mjs\nM\t.github/workflows/verify.yml",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = doThing();\n",
  });
  const dyn = resolveDynamicAngles({
    configuredAngles: DRAFT_ANGLES,
    changeCategories: result.t1.changeCategories,
    ambiguous: result.ambiguous,
  });
  // core subset present …
  for (const a of ["scope", "correctness", "coverage", "determinism", "contract-surface"]) {
    assert.ok(dyn.recommendedAngles.includes(a), `expected ${a} in core subset`);
  }
  // … unioned with the CI-specific lens.
  assert.ok(dyn.recommendedAngles.includes("ci-guard"), "workflow file must pull ci-guard");
  // still narrower than the full pool (peripheral non-CI lenses stay dropped).
  assert.ok(dyn.recommendedAngles.includes("link-check") === false, "no docs → no link-check");
  assert.ok(dyn.recommendedAngles.length < DRAFT_ANGLES.length);
});

test("analyzeDiff → resolveDynamicAngles: mixed code+docs unions link-check, not ci-guard", () => {
  const result = analyzeDiff({
    nameStatusOutput: "M\tpackages/core/src/foo.mjs\nM\tdocs/guide.md",
    diffOutput: "@@ -1,1 +1,1 @@\n+const x = doThing();\n",
  });
  assert.ok(result.t1.changeCategories.includes("DOCS_ONLY"));
  const dyn = resolveDynamicAngles({
    configuredAngles: DRAFT_ANGLES,
    changeCategories: result.t1.changeCategories,
    ambiguous: result.ambiguous,
  });
  assert.ok(dyn.recommendedAngles.includes("link-check"), "docs file must pull link-check");
  assert.ok(dyn.recommendedAngles.includes("ci-guard") === false, "no workflow → no ci-guard");
});

test("analyzeDiff: pure single-surface diffs keep exclusive semantics (no over-union)", () => {
  // Presence-unioning must only apply to mixed (hunk-level) diffs; a pure CI or
  // pure docs diff still resolves to just its exclusive category.
  assert.deepEqual(
    analyzeDiff({ nameStatusOutput: "M\t.github/workflows/verify.yml" }).t1.changeCategories,
    ["CI_ONLY"],
  );
  assert.deepEqual(
    analyzeDiff({ nameStatusOutput: "M\tdocs/guide.md" }).t1.changeCategories,
    ["DOCS_ONLY", "PROSE_PRESENT"], // #1442: narrative docs/*.md is prose
  );
});

test("analyzeDiff: .markdown-only diff → DOCS_ONLY", () => {
  // Root-level, NOT under docs/ — the extension rule alone must classify it
  // (the reported consumer shape is a root-level <branch>.markdown changelog).
  const result = analyzeDiff({ nameStatusOutput: "M\tCHANGELOG.markdown" });
  assert.equal(result.t0.allDocs, true);
  assert.deepEqual(result.t1.changeCategories, ["DOCS_ONLY"]);
});

test("analyzeDiff: .devloops-only diff → CONFIG_ONLY", () => {
  const result = analyzeDiff({ nameStatusOutput: "M\t.devloops" });
  assert.deepEqual(result.t1.changeCategories, ["CONFIG_ONLY"]);
});

test("analyzeDiff → resolveDynamicAngles: .devloops + .markdown repro classifies docs+config, no fallback (#1450)", () => {
  const result = analyzeDiff({
    nameStatusOutput: "M\t.devloops\nA\tfoo.markdown",
    diffOutput:
      "--- a/.devloops\n+++ b/.devloops\n@@ -1,1 +1,1 @@\n-old\n+new\n" +
      "--- /dev/null\n+++ b/foo.markdown\n@@ -0,0 +1,1 @@\n+# hi\n",
  });
  assert.equal(result.ambiguous, false);
  assert.ok(result.t1.changeCategories.includes("DOCS_ONLY"));
  assert.ok(result.t1.changeCategories.includes("CONFIG_ONLY"));

  const dyn = resolveDynamicAngles({
    configuredAngles: DRAFT_ANGLES,
    changeCategories: result.t1.changeCategories,
    ambiguous: result.ambiguous,
  });
  assert.ok(dyn.recommendedAngles.includes("link-check"), "docs file must pull link-check");
  assert.ok(dyn.recommendedAngles.includes("config-drift"), "config file must pull config-drift");
  // Pin the exact pruned set: a loose length check hid that the .devloops
  // hunk's -old/+new lines also emit LOGIC_CHANGE (analyzeT1's hasLogicChange
  // is not file-kind-gated), which pulls the code-review core alongside the
  // docs/config lenses. Any change to that behavior must surface here.
  assert.deepEqual(
    [...dyn.recommendedAngles].sort(),
    [
      "config-drift",
      "contract-surface",
      "correctness",
      "coverage",
      "determinism",
      "gate-evidence",
      "input-validation",
      "link-check",
      "pr-description",
      "scope",
      "state-concurrency",
    ],
  );
});

test("classifyFile: license and ownership files are not unknown (#2732)", () => {
  for (const f of [".gitignore", ".gitattributes", ".editorconfig", ".dockerignore", "CODEOWNERS"]) {
    assert.equal(classifyFile(f), "config", f);
  }
  for (const f of ["LICENSE", "LICENSE-MIT", "LICENSE-APACHE", "COPYING", "NOTICE", "AUTHORS", "LICENSE.md", "LICENSE-MIT.txt"]) {
    assert.equal(classifyFile(f), "docs", f);
  }
  assert.equal(classifyFile(".nvmrc"), "unknown");
  assert.equal(classifyFile(".ruby-version"), "unknown");
});

test("classifyFile: .github/CODEOWNERS stays ci (the .github/ rule wins)", () => {
  assert.equal(classifyFile(".github/CODEOWNERS"), "ci");
});
