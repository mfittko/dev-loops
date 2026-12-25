import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, test } from "bun:test";

import { runNode } from "../_helpers.mjs";
import { validatePlanFile } from "../../scripts/refine/validate-plan-file.mjs";
import { validateSpikeFile } from "../../scripts/refine/validate-spike-file.mjs";

// `sections` rows are [heading, valid body, code when missing or empty].
const VALIDATORS = [
  {
    checker: "validate-plan-file",
    validate: validatePlanFile,
    emptied: "Objective",
    sections: [
      ["Status", "in progress", "missing_status"],
      ["Objective", "Prove the thing works.", "missing_objective"],
      ["In scope", "- the bounded slice", "missing_in_scope"],
      ["Explicit non-goals", "- no broad rewrite", "missing_explicit_non_goals"],
    ],
  },
  {
    checker: "validate-spike-file",
    validate: validateSpikeFile,
    emptied: "Findings",
    sections: [
      ["Question", "Can we use approach X to solve Y?", "missing_question"],
      ["Approach", "- prototype the call path", "missing_approach"],
      ["Findings", "- X works but is slow", "missing_findings"],
      ["Recommendation", "- adopt X with a cache", "missing_recommendation"],
    ],
  },
];

for (const { checker, validate, emptied, sections } of VALIDATORS) {
  const build = ({ omit, empty } = {}) => `# my file\n\n${sections
    .filter(([heading]) => heading !== omit)
    .map(([heading, body]) => `## ${heading}\n\n${heading === empty ? "" : body}\n`)
    .join("\n")}`;
  const codes = (result) => result.errors.map((error) => error.code);
  const allCodes = sections.map(([, , code]) => code);

  describe(`${checker} (pure)`, () => {
    test("valid file with all base sections is ok", () => {
      const result = validate(build());
      assert.equal(result.checker, checker);
      assert.equal(result.ok, true);
      assert.deepEqual(result.errors, []);
    });

    test("each missing base section yields a distinct missing_* code", () => {
      for (const [heading, , code] of sections) {
        const result = validate(build({ omit: heading }));
        assert.equal(result.ok, false, `${heading} missing should fail`);
        assert.deepEqual(codes(result), [code]);
      }
    });

    test("empty-body section is malformed (same missing_* code)", () => {
      const result = validate(build({ empty: emptied }));
      assert.equal(result.ok, false);
      assert.deepEqual(codes(result), [sections.find(([heading]) => heading === emptied)[2]]);
    });

    test("all-missing reports one error per base section", () => {
      const result = validate("# empty file\n");
      assert.equal(result.ok, false);
      assert.deepEqual(codes(result), allCodes);
    });

    test("non-string input is rejected", () => {
      const result = validate(null);
      assert.equal(result.ok, false);
      assert.deepEqual(codes(result), allCodes);
    });
  });

  describe(`${checker} CLI`, () => {
    const cliPath = path.resolve(`scripts/refine/${checker}.mjs`);
    let dir;
    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), `${checker}-`));
    });
    afterAll(async () => {
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    test("--json prints the verdict and exits 0 even when invalid", async () => {
      const inputPath = path.join(dir, "bad.md");
      await writeFile(inputPath, "# bad\n", "utf8");
      const { code, stdout } = await runNode(cliPath, ["--input", inputPath, "--json"]);
      assert.equal(code, 0, "validation verdict is in the payload, not the exit code");
      const parsed = JSON.parse(stdout.trim());
      assert.equal(parsed.checker, checker);
      assert.equal(parsed.ok, false);
    });

    test("--help exits 0 and prints usage", async () => {
      const { code, stdout } = await runNode(cliPath, ["--help"]);
      assert.equal(code, 0);
      assert.match(stdout, /Usage:/u);
    });

    test("missing --input exits non-zero (arg error)", async () => {
      const { code } = await runNode(cliPath, []);
      assert.equal(code, 1);
    });

    test("unreadable path exits non-zero (path error)", async () => {
      const { code } = await runNode(cliPath, ["--input", path.join(dir, "nope.md")]);
      assert.equal(code, 1);
    });
  });
}
