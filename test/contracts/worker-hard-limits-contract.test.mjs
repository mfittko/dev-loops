// Workers receive common write limits and role-specific lifecycle limits.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { TEMPLATE_WORKER_RULES } from "../../scripts/github/_work-order-protocol.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel) => readFile(`${repoRoot}${rel}`, "utf8");

function hardLimits(text) {
  const match = text.match(/^## Hard limits\n([\s\S]*?)(?=^## |$(?![\s\S]))/m);
  assert.ok(match, "missing ## Hard limits section");
  return match[1];
}

for (const file of ["agents/templates/fixer.md", "agents/templates/developer.md"]) {
  test(`${file} has a Hard limits section with the worker limits`, async () => {
    const section = hardLimits(await read(file));
    assert.match(TEMPLATE_WORKER_RULES, /Write repository files and JSON outputs only with the file-write and file-edit tools/);
    assert.match(TEMPLATE_WORKER_RULES, /Never write a repository file with a redirect, `tee`, `sed -i` or `perl -i`/);
    assert.match(section, /--allow-untick/);
    assert.match(section, /--allow-cross-issue/);
    assert.match(section, /merge script/);
    assert.match(section, /approve-merge/);
  });
}

test("agents/templates/fixer.md states the stale-prose search rule", async () => {
  const text = (await read("agents/templates/fixer.md")).replace(/\s+/g, " ");
  assert.match(text, /stale or contradicting prose/);
  for (const root of ["`skills/`", "`agents/`", "`docs/`", "`docs/decisions/`", "`scripts/`", "`packages/core/src/`", "`test/`"]) {
    assert.ok(text.includes(root), `missing search root ${root}`);
  }
  assert.match(text, /Fix every in-scope hit in the same pass/);
  assert.match(text, /siteCoverage\[\]\.sites\[\]/);
  assert.match(text, /out-of-scope reason/);
});
