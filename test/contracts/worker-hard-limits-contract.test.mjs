// Workers receive common write limits and role-specific lifecycle limits.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { TEMPLATE_WORKER_RULES } from "../../scripts/github/_work-order-protocol.mts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel) => readFile(`${repoRoot}${rel}`, "utf8");

function hardLimits(text) {
  const match = text.match(/^## Hard limits\n([\s\S]*?)(?=^## |$(?![\s\S]))/m);
  assert.ok(match, "missing ## Hard limits section");
  return match[1];
}

test("the common worker rules name the write tools and the refused write forms", () => {
  assert.match(TEMPLATE_WORKER_RULES, /file-write and file-edit tools/);
  assert.match(TEMPLATE_WORKER_RULES, /`tee`, `sed -i` or `perl -i`/);
});

for (const file of ["agents/templates/fixer.md", "agents/templates/developer.md"]) {
  test(`${file} has a Hard limits section with the worker limits`, async () => {
    const section = hardLimits(await read(file));
    assert.match(section, /--allow-untick/);
    assert.match(section, /--allow-cross-issue/);
    assert.match(section, /merge script/);
    assert.match(section, /approve-merge/);
  });
}

test("agents/templates/fixer.md names the stale-prose search roots and the coverage field", async () => {
  const text = await read("agents/templates/fixer.md");
  for (const root of ["`skills/`", "`agents/`", "`docs/`", "`scripts/`", "`packages/core/src/`", "`test/`"]) {
    assert.ok(text.includes(root), `missing search root ${root}`);
  }
  assert.match(text, /siteCoverage\[\]\.sites\[\]/);
});
