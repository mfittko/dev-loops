import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const fromRepoRoot = (relativePath) => new URL(`../../${relativePath}`, import.meta.url);
const readRepo = (relativePath) => readFile(fromRepoRoot(relativePath), 'utf8');

test('ui artifact contract doc defines named-state artifacts and auto-scoped CI enforcement', async () => {
  const [doc, indexDoc, localImplementationSkill, ciWorkflow] = await Promise.all([
    readRepo('skills/docs/ui-artifact-contract.md'),
    readRepo('docs/index.md'),
    readRepo('skills/local-implementation/SKILL.md'),
    readRepo('.github/workflows/ci.yml'),
  ]);

  // dev-loop is the single public entrypoint — pin the token, not the sentence around it.
  assert.match(doc, /`dev-loop`/i);
  // Single-entrypoint invariant: durable heading-level terminology, so pinning it
  // survives prose rewords but trips on a deletion/flip of the invariant.
  assert.match(doc, /single public entrypoint/i);

  // The five named-state artifact filenames are the load-bearing bundle contract.
  for (const artifact of ['screenshot.png', 'state.json', 'snapshot.json', 'axe.json', 'console.json']) {
    assert.match(doc, new RegExp(artifact.replace('.', '\\.'), 'i'), `doc must document artifact ${artifact}`);
  }
  assert.match(doc, /axe-core/i);

  // The "named UI state" concept heading is the durable definitional anchor —
  // guarded independently of the named-states path literal below.
  assert.match(doc, /named UI state/i);

  // Canonical artifact directory layout anchor.
  assert.match(doc, /test-results\/ui-smoke\/<sliceId>\/named-states\/<state-slug>/i);

  // Manual screenshot-alone artifacts are documented. Match the
  // durable tokens so a legitimate reword of the surrounding prose does not break.
  assert.match(doc, /screenshot alone/i);

  // Auto-scoped CI enforcement: the level 3 artifacts name the durable `auto-scoped` token.
  assert.match(doc, /auto-scoped into CI/i);
  assert.match(doc, /ui-e2e-scoping-step\.md/i);

  // Fail-closed on missing/malformed required artifacts.
  assert.match(doc, /missing or malformed/i);
  assert.match(indexDoc, /ui-artifact-contract\.md/i);
  assert.match(localImplementationSkill, /\.\.\/docs\/ui-artifact-contract\.md/i);
  assert.match(ciWorkflow, /viewer-smoke:/i);
});
