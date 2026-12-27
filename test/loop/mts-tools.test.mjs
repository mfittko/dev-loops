// Each tool that lists or classifies source files reads `.mts` files too.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { resolveScriptPath } from "../../cli/index.mjs";
import { isRuntimeSourceFile, collectRuntimeCitations } from "../../scripts/docs/validate-rule-ownership.mjs";
import { listHelpScripts } from "../../scripts/docs/lint-command-usage.mjs";
import { resolveRelativeImport } from "../../scripts/github/build-adjacent-bundle.mjs";
import { scanRefusals } from "../../scripts/loop/check-refusal-recovery.mjs";
import { buildImplementationBrief } from "../../scripts/loop/implementation-brief.mjs";
import { classifyValidationCommand, resolveTargetedValidation, readValidationPaths } from "@dev-loops/core/loop/validation-classify";
import { runGitFixture } from "../_helpers.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");

async function tree(files, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mts-tools-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), text);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the refusal check reports a .mts refusal under its .mjs name", () =>
  tree({ "scripts/loop/x.mts": "export const r = { ok: false };\n" }, (root) => {
    assert.deepEqual(scanRefusals(root), [{ file: "scripts/loop/x.mjs", line: 1, recovery: false }]);
  }));

test("the usage lint lists a .mts script and keeps a library entry under its .mjs name", () =>
  tree({ "scripts/loop/x.mts": "", "scripts/loop/lib.mts": "" }, (root) => {
    assert.deepEqual(listHelpScripts({ root, libraries: ["scripts/loop/lib.mjs"] }), ["scripts/loop/x.mts"]);
  }));

test("the rule ownership check reads a .mts file", () =>
  tree({ "scripts/x.mts": 'throw new Error("refused: SOME-TEST-RULE");\n' }, async (root) => {
    assert.equal(isRuntimeSourceFile("x.mts", "scripts/x.mts"), true);
    assert.match(JSON.stringify([...await collectRuntimeCitations(root)]), /SOME-TEST-RULE/);
  }));

test("the adjacent bundle resolves an import of a .mts file", () => {
  assert.equal(resolveRelativeImport("src/a.mjs", "./b", new Set(["src/b.mts"])), "src/b.mts");
});

test("the implementation brief lists a .mts importer", () =>
  tree({ "src/a.mts": "export const a = 1;\n", "src/user.mts": 'import { a } from "./a.mts";\n' }, async (root) => {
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

test("the CLI router starts the .mts file only when the .mjs file is absent", () =>
  tree({ "scripts/a.mts": "", "scripts/b.mts": "", "scripts/b.mjs": "" }, (root) => {
    assert.equal(resolveScriptPath("scripts/a.mjs", root), path.join(root, "scripts/a.mts"));
    assert.equal(resolveScriptPath("scripts/b.mjs", root), path.join(root, "scripts/b.mjs"));
    assert.equal(resolveScriptPath("scripts/none.mjs", root), path.join(root, "scripts/none.mjs"));
  }));
