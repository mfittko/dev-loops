// Each tool that lists or classifies source files reads `.mts` files too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { isRuntimeSourceFile, collectRuntimeCitations } from "../../scripts/docs/validate-rule-ownership.mts";
import { listHelpScripts } from "../../scripts/docs/lint-command-usage.mts";
import { resolveRelativeImport } from "../../scripts/lib/import-scan.mts";
import { scanRefusals } from "../../scripts/loop/check-refusal-recovery.mts";
import { buildImplementationBrief } from "../../scripts/loop/implementation-brief.mts";
import { readValidationPaths } from "@dev-loops/core/config";
import { classifyValidationCommand, resolveTargetedValidation } from "@dev-loops/core/loop/validation-classify";
import { renderGuardHook } from "@dev-loops/core/loop/default-branch-guard";
import { scriptCommand } from "../../scripts/lib/timeout-flag.mts";
import { ensureTrustConfigCheckout, isSourceModule, runGitFixture, withFiles } from "../_helpers.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");

test("the refusal check reports a .mts refusal under its .mjs name", () =>
  withFiles({ "scripts/loop/x.mts": "export const r = { ok: false };\n" }, (root) => {
    assert.deepEqual(scanRefusals(root), [{ file: "scripts/loop/x.mjs", line: 1, recovery: false }]);
  }));

test("the usage lint lists a .mts script and keeps a library entry under its .mjs name", () =>
  withFiles({ "scripts/loop/x.mts": "", "scripts/loop/lib.mts": "" }, (root) => {
    assert.deepEqual(listHelpScripts({ root, libraries: ["scripts/loop/lib.mjs"] }), ["scripts/loop/x.mts"]);
  }));

test("the rule ownership check reads a .mts file", () =>
  withFiles({ "scripts/x.mts": 'throw new Error("refused: SOME-TEST-RULE");\n' }, async (root) => {
    assert.equal(isRuntimeSourceFile("x.mts", "scripts/x.mts"), true);
    assert.match(JSON.stringify([...await collectRuntimeCitations(root)]), /SOME-TEST-RULE/);
  }));

test("the adjacent bundle resolves an import of a .mts file", () => {
  assert.equal(resolveRelativeImport("src/a.mjs", "./b", new Set(["src/b.mts"])), "src/b.mts");
});

test("the implementation brief lists a .mts importer", () =>
  withFiles({ "src/a.mts": "export const a = 1;\n", "src/user.mts": 'import { a } from "./a.mts";\n' }, async (root) => {
    runGitFixture(root, ["init", "-q"]);
    runGitFixture(root, ["add", "-A"]);
    const body = "## AC / DoD matrix\n\n| Acceptance criterion | Definition of done |\n|---|---|\n| a | b |\n";
    const brief = await buildImplementationBrief({ body, repoRoot: root, paths: ["src/a.mts"] });
    assert.deepEqual(brief.importers, { "src/a.mts": { files: ["src/user.mts"] } });
  }));

test("a validation command that names a .mts script is classified like its .mjs form", () => {
  assert.equal(classifyValidationCommand("./scripts/verify.mts"), "full-repository");
  assert.equal(classifyValidationCommand("node scripts/verify.mts"), "full-repository");
  assert.equal(classifyValidationCommand("bun scripts/run-bun-test.mts test/a.test.mjs"), "targeted");
});

test(".devloops selects the generated-file and run-viewer checks for a .mts path", () => {
  const paths = readValidationPaths(REPO);
  for (const [file, command] of [["scripts/claude/generate-claude-assets.mts", "bun run assets:check"], ["scripts/loop/inspect-run-viewer.mts", "bun run test:playwright:viewer"]]) {
    assert.ok(resolveTargetedValidation([file], paths).commands.includes(command), file);
  }
});

test("no script detects its direct run by its own file name, which a .mts source would not match", () => {
  const named = readdirSync(path.join(REPO, "scripts"), { recursive: true })
    .filter((name) => isSourceModule(name) && !name.includes("vendor"))
    .filter((name) => /process\.argv\[1\]\.(?:includes|endsWith)\(/.test(readFileSync(path.join(REPO, "scripts", name), "utf8")));
  assert.deepEqual(named, []);
});

test("the pre-commit hook runs a scanner that exists as .mts only", () =>
  withFiles({ "scripts/security/scan-staged-diff.mts": 'console.error("SCANNED"); process.exit(1);\n' }, async (root) => {
    runGitFixture(root, ["init", "-q", "-b", "work"]);
    const hook = renderGuardHook("pre-commit", "main");
    // The package build rewrites a literal path of a moved file to `.mjs`.
    assert.doesNotMatch(hook, /scan-staged-diff\.mts/);
    await writeFile(path.join(root, "hook"), hook);
    const result = spawnSync("sh", ["hook"], { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.match(result.stderr, /SCANNED[\s\S]*secret-scan:/);
  }));

test("a reissue command names a .mts script by its .mjs command name", () => {
  assert.match(scriptCommand(new URL("../../scripts/github/x.mts", import.meta.url).href), / scripts\/github\/x\.mjs$/);
});

test("the trust fixture setup reads a script that exists as .mts only", () =>
  withFiles({ "scripts/x.mts": "loadCommentTrustConfigOrExit();\n" }, (root) => {
    ensureTrustConfigCheckout(root, path.join(root, "scripts/x.mjs"));
    assert.ok(existsSync(path.join(root, ".git")));
  }));

test("the CLI router starts the .mts file only when the .mjs file is absent", () =>
  withFiles({ "scripts/a.mts": "", "scripts/b.mts": "", "scripts/b.mjs": "" }, (root) => {
    assert.equal(resolveScriptPath("scripts/a.mjs", root), path.join(root, "scripts/a.mts"));
    assert.equal(resolveScriptPath("scripts/b.mjs", root), path.join(root, "scripts/b.mjs"));
    assert.equal(resolveScriptPath("scripts/none.mjs", root), path.join(root, "scripts/none.mjs"));
  }));
