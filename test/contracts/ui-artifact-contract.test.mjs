import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const fromRepoRoot = (relativePath) => new URL(`../../${relativePath}`, import.meta.url);
const readRepo = (relativePath) => readFile(fromRepoRoot(relativePath), 'utf8');

test('ui artifact contract doc names the artifacts and their path, is linked and CI runs the viewer smoke', async () => {
  const [doc, indexDoc, localImplementationSkill, ciWorkflow] = await Promise.all([
    readRepo('skills/docs/ui-artifact-contract.md'),
    readRepo('docs/index.md'),
    readRepo('skills/local-implementation/SKILL.md'),
    readRepo('.github/workflows/ci.yml'),
  ]);

  for (const token of [
    'screenshot.png', 'state.json', 'snapshot.json', 'axe.json', 'console.json',
    'test-results/ui-smoke/<sliceId>/named-states/<state-slug>', 'ui-e2e-scoping-step.md',
  ]) {
    assert.ok(doc.includes(token), `doc names ${token}`);
  }
  assert.match(indexDoc, /ui-artifact-contract\.md/);
  assert.match(localImplementationSkill, /\.\.\/docs\/ui-artifact-contract\.md/);
  assert.match(ciWorkflow, /viewer-smoke:/);
});
