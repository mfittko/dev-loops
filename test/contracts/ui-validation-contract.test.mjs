import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const fromRepoRoot = (relativePath) => new URL(`../../${relativePath}`, import.meta.url);
const readRepo = (relativePath) => readFile(fromRepoRoot(relativePath), "utf8");

test("ui validation contract names the registry, suite and check identifiers of the worked example", async () => {
  const contract = await readRepo("skills/docs/ui-validation-contract.md");

  for (const token of [
    'DECK_REGISTRY["intro-deck"]', "defineDeckSuite", "REGISTERED_ARTIFACT_PATHS", "ui_e2e_scoping",
    "deck-smoke", "UI_E2E_CHECK_NAMES", "ui-e2e-scoping-step.md", "deck-fit-harness.mjs",
  ]) {
    assert.ok(contract.includes(token), `contract names ${token}`);
  }
});

test("local-implementation skill points to the ui validation contract", async () => {
  const localImplementationSkill = await readRepo("skills/local-implementation/SKILL.md");

  assert.match(localImplementationSkill, /docs\/ui-validation-contract\.md/);
  assert.match(localImplementationSkill, /ui-e2e-scoping-step\.md/);
});
