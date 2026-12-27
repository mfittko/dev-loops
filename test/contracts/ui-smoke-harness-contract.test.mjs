import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const fromRepoRoot = (relativePath) => new URL(`../../${relativePath}`, import.meta.url);
const readRepo = (relativePath) => readFile(fromRepoRoot(relativePath), 'utf8');

test('ui smoke harness doc names its helpers and artifacts and is linked', async () => {
  const [doc, indexDoc, localImplementationSkill] = await Promise.all([
    readRepo('skills/docs/ui-smoke-harness.md'),
    readRepo('docs/index.md'),
    readRepo('skills/local-implementation/SKILL.md'),
  ]);

  for (const token of [
    'webkit-smoke-harness.mjs', 'captureNamedUiState', 'ui-e2e-scoping-step.md', 'ui-artifact-contract.md',
    'screenshot.png', 'state.json', 'snapshot.json', 'axe.json', 'console.json',
    'test-results/ui-smoke/inspect-run-viewer', 'playwright-report/ui-smoke/inspect-run-viewer',
  ]) {
    assert.ok(doc.includes(token), `doc names ${token}`);
  }
  assert.match(indexDoc, /ui-smoke-harness\.md/);
  assert.match(localImplementationSkill, /\.\.\/docs\/ui-smoke-harness\.md/);
});
