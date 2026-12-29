import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, win32 } from 'node:path';
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import { assertSafeOutputRelationship, assertUniquePublishTargets, buildSite, injectNav, resolveRepoUrl, STATE_ATLAS, SIMULATOR_MODELS } from '../../scripts/pages/build-site.mts';
import { ARTICLES, DECKS, LANDING, NAV_LINKS, PAGES }from '../../scripts/pages/pages.mts';

// A deck publishes under its outFile when set (the deep-dive article and deck
// share the source basename), else its source file name.
const deckOut = (d) => d.outFile ?? d.file;

const REPO_URL = 'https://github.com/mfittko/dev-loops';

// Extract the .site-nav-gh anchor's href and inner HTML so assertions bind to
// that specific anchor (not any <svg> that may appear in page content).
function ghAnchor(html) {
  const m = html.match(/<a class="site-nav-gh"[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/s);
  assert.ok(m, 'page has a .site-nav-gh anchor');
  return { href: m[1], inner: m[2] };
}

test('State Atlas retains the trusted Mermaid 11.15.0 distribution bytes', async () => {
  const source = new URL('../../scripts/loop/inspect-run-viewer/vendor/mermaid.min.js', import.meta.url);
  const digest = createHash('sha256').update(await readFile(source)).digest('hex');
  assert.equal(digest, '70137e77bb273bb2ef972b86e8b0400cca8be53cb25bfc45911a186dc98665de');
});

test('build-site: index is the intro article, all resources published, nav links the others', async () => {
  const out = await mkdtemp(join(tmpdir(), 'pages-site-'));
  try {
    const result = await buildSite({ outDir: out });

    // Every deep-dive article and deck is published alongside the index.
    for (const r of ARTICLES) {
      await stat(join(out, r.file)); // throws if missing
    }
    for (const d of DECKS) {
      await stat(join(out, deckOut(d))); // throws if missing
    }

    const stateGraphDeck = DECKS.find((d) => d.file === 'state-graph-surface.html');
    assert.ok(stateGraphDeck, 'state-graph deck is registered for Pages publication');
    assert.equal(
      await readFile(join(out, deckOut(stateGraphDeck)), 'utf8'),
      await readFile(join(process.cwd(), 'docs', 'presentations', stateGraphDeck.file), 'utf8'),
      'Pages copies the CSP-safe state-graph deck byte-for-byte',
    );
    const index = await readFile(join(out, 'index.html'), 'utf8');
    const findingFlowDeck = DECKS.find((d) => d.file === 'finding-the-flow.html');
    assert.ok(findingFlowDeck, 'Finding the flow is registered for Pages publication');
    assert.equal(deckOut(findingFlowDeck), 'finding-the-flow.html');
    assert.deepEqual(
      await readFile(join(out, 'finding-the-flow.html')),
      await readFile(join(process.cwd(), 'docs', 'presentations', 'finding-the-flow.html')),
      'Pages copies Finding the flow byte-for-byte',
    );
    assert.ok(index.includes('href="finding-the-flow.html">Finding the flow (deck)</a>'), 'landing nav links Finding the flow');
    // The landing page is the intro article (its content), not the old deck index.
    assert.ok(index.includes('Introducing dev-loops'), 'index is the intro article');
    assert.ok(!index.includes('<h1>Presentation Decks</h1>'), 'old deck-index landing is gone');
    // The nav links every other resource.
    for (const l of NAV_LINKS) {
      assert.ok(index.includes(`href="${l.file}"`), `nav links ${l.file}`);
      assert.ok(index.includes(`>${l.label}</a>`), `nav shows ${l.label}`);
    }
    assert.ok(index.includes('class="site-nav"'), 'index carries the nav bar');
    // Nav's GitHub anchor links the repo with an inline (CSP-safe) icon.
    const indexGh = ghAnchor(index);
    assert.equal(indexGh.href, REPO_URL, 'index GitHub nav anchor links the repo');
    assert.ok(indexGh.inner.includes('<svg'), 'index GitHub nav anchor uses an inline SVG icon');

    // Deep-dive articles also carry the nav so the set is navigable.
    const deep = await readFile(join(out, ARTICLES[0].file), 'utf8');
    assert.ok(deep.includes('href="finding-the-flow.html">Finding the flow (deck)</a>'), 'deep-dive nav links Finding the flow');
    assert.ok(deep.includes('class="site-nav"'), 'deep-dive article carries the nav bar');
    const deepGh = ghAnchor(deep);
    assert.equal(deepGh.href, REPO_URL, 'deep-dive GitHub nav anchor links the repo');
    assert.ok(deepGh.inner.includes('<svg'), 'deep-dive GitHub nav anchor uses an inline SVG icon');

    assert.deepEqual(
      result.files.sort(),
      [
        'index.html',
        ...ARTICLES.map((a) => a.file),
        ...DECKS.map((d) => deckOut(d)),
        STATE_ATLAS.file,
        'assets/mermaid.min.js',
        ...SIMULATOR_MODELS.map((file) => `assets/${file}`),
        '.dev-loops-pages-output',
      ].sort(),
    );
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('build-site: relative repoRoot uses the same default output as its absolute path', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'pages-relative-root-'));
  const relativeRoot = relative(process.cwd(), repoRoot);
  try {
    await writeFile(join(repoRoot, 'package.json'), JSON.stringify({ repository: REPO_URL }), 'utf8');
    await mkdir(join(repoRoot, 'docs', 'articles'), { recursive: true });
    await mkdir(join(repoRoot, 'docs', 'articles', 'assets'), { recursive: true });
    for (const file of SIMULATOR_MODELS) {
      await writeFile(join(repoRoot, 'docs', 'articles', 'assets', file), 'export function createModel() {}', 'utf8');
    }
    await mkdir(join(repoRoot, 'docs', 'presentations'), { recursive: true });
    await mkdir(join(repoRoot, 'scripts', 'loop', 'inspect-run-viewer', 'vendor'), { recursive: true });
    await writeFile(join(repoRoot, 'docs', 'articles', LANDING.file), '<style></style><body>landing</body>', 'utf8');
    for (const article of ARTICLES) {
      await writeFile(join(repoRoot, 'docs', 'articles', article.file), '<style></style><body>article</body>', 'utf8');
    }
    for (const deck of DECKS) {
      await writeFile(join(repoRoot, 'docs', 'presentations', deck.file), `deck: ${deck.file}`, 'utf8');
    }
    await writeFile(join(repoRoot, 'scripts', 'loop', 'inspect-run-viewer', 'vendor', 'mermaid.min.js'), '', 'utf8');

    const result = await buildSite({ repoRoot: relativeRoot });

    assert.equal(result.out, join(repoRoot, 'site'));
    await stat(join(result.out, 'index.html'));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('build-site: invalid repoRoot preserves a pre-existing site directory', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'pages-invalid-root-'));
  const sentinel = join(repoRoot, 'site', 'sentinel.txt');
  try {
    await mkdir(join(repoRoot, 'site'));
    await writeFile(sentinel, 'preserve me', 'utf8');

    await assert.rejects(() => buildSite({ repoRoot }), /package\.json/);

    assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('build-site: incomplete repoRoot with valid package metadata preserves a pre-existing site directory', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'pages-incomplete-root-'));
  const sentinel = join(repoRoot, 'site', 'sentinel.txt');
  try {
    await writeFile(join(repoRoot, 'package.json'), JSON.stringify({ repository: REPO_URL }), 'utf8');
    await mkdir(join(repoRoot, 'docs', 'articles'), { recursive: true });
    await mkdir(join(repoRoot, 'docs', 'presentations'), { recursive: true });
    await mkdir(join(repoRoot, 'scripts', 'loop', 'inspect-run-viewer', 'vendor'), { recursive: true });
    for (const article of ARTICLES) {
      await writeFile(join(repoRoot, 'docs', 'articles', article.file), '<style></style><body>article</body>', 'utf8');
    }
    for (const deck of DECKS) {
      await writeFile(join(repoRoot, 'docs', 'presentations', deck.file), `deck: ${deck.file}`, 'utf8');
    }
    await writeFile(join(repoRoot, 'scripts', 'loop', 'inspect-run-viewer', 'vendor', 'mermaid.min.js'), '', 'utf8');
    await mkdir(join(repoRoot, 'site'));
    await writeFile(sentinel, 'preserve me', 'utf8');

    await assert.rejects(() => buildSite({ repoRoot }), { code: 'ENOENT' });

    assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('build-site: complete repoRoot with a malformed article preserves a pre-existing site directory', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'pages-malformed-root-'));
  const sentinel = join(repoRoot, 'site', 'sentinel.txt');
  try {
    await writeFile(join(repoRoot, 'package.json'), JSON.stringify({ repository: REPO_URL }), 'utf8');
    await mkdir(join(repoRoot, 'docs', 'articles'), { recursive: true });
    await mkdir(join(repoRoot, 'docs', 'articles', 'assets'), { recursive: true });
    for (const file of SIMULATOR_MODELS) {
      await writeFile(join(repoRoot, 'docs', 'articles', 'assets', file), 'export function createModel() {}', 'utf8');
    }
    await mkdir(join(repoRoot, 'docs', 'presentations'), { recursive: true });
    await mkdir(join(repoRoot, 'scripts', 'loop', 'inspect-run-viewer', 'vendor'), { recursive: true });
    await writeFile(join(repoRoot, 'docs', 'articles', LANDING.file), '<style></style><body>landing</body>', 'utf8');
    for (const article of ARTICLES) {
      await writeFile(join(repoRoot, 'docs', 'articles', article.file), '<body>article without style</body>', 'utf8');
    }
    for (const deck of DECKS) {
      await writeFile(join(repoRoot, 'docs', 'presentations', deck.file), `deck: ${deck.file}`, 'utf8');
    }
    await writeFile(join(repoRoot, 'scripts', 'loop', 'inspect-run-viewer', 'vendor', 'mermaid.min.js'), '', 'utf8');
    await mkdir(join(repoRoot, 'site'));
    await writeFile(sentinel, 'preserve me', 'utf8');

    await assert.rejects(() => buildSite({ repoRoot }), /cannot inject nav/);

    assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('build-site: state atlas is generated from the code tables, navigable, with the mermaid asset', async () => {
  const out = await mkdtemp(join(tmpdir(), 'pages-atlas-'));
  try {
    await buildSite({ outDir: out });

    // The vendored mermaid runtime is copied so the atlas page can load it.
    await stat(join(out, 'assets', 'mermaid.min.js')); // throws if missing

    const atlas = await readFile(join(out, STATE_ATLAS.file), 'utf8');

    // The atlas carries the shared nav (so it is part of the navigable set) and
    // references the mermaid asset rather than inlining it.
    assert.ok(atlas.includes('class="site-nav"'), 'atlas carries the nav bar');
    assert.ok(atlas.includes('src="assets/mermaid.min.js"'), 'atlas references the mermaid asset');

    // Mermaid sources emitted straight from the code tables — sentinel states
    // from each of the four core tables must appear verbatim. `round_cap_clean_fallback`
    // is a terminal copilot state, so it renders as a `-->` edge to [*].
    assert.ok(atlas.includes('round_cap_clean_fallback -->'), 'copilot STATE/TRANSITIONS rendered');
    assert.ok(atlas.includes('waiting_for_review_request'), 'reviewer REVIEWER_STATE rendered');
    assert.ok(atlas.includes('handoff_to_copilot_loop'), 'outer OUTER_STATE rendered');
    assert.ok(atlas.includes('copilot_pr_followup'), 'public dev-loop gate contract rendered');

    // The atlas is off the nav; the simulator footer links it, and the nav links the simulator.
    const index = await readFile(join(out, 'index.html'), 'utf8');
    assert.ok(!index.includes(`href="${STATE_ATLAS.file}"`), 'landing nav omits the atlas');
    const simulator = await readFile(join(out, 'simulator.html'), 'utf8');
    assert.ok(simulator.includes(`href="${STATE_ATLAS.file}"`), 'simulator footer links the atlas');
    assert.ok(simulator.includes('href="simulator-overview.html"'), 'simulator links its overview');
    assert.ok(index.includes('href="simulator-overview.html">Simulator</a>'), 'landing nav links the lifecycle overview entrypoint');
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('build-site: fresh builds emit byte-identical atlas output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pages-atlas-determinism-'));
  try {
    const first = join(root, 'first');
    const second = join(root, 'second');
    await buildSite({ outDir: first });
    await buildSite({ outDir: second });
    assert.deepEqual(
      await readFile(join(second, STATE_ATLAS.file)),
      await readFile(join(first, STATE_ATLAS.file)),
      'published atlas bytes must not depend on output location or per-build randomness',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('injectNav fails closed when a page lacks the expected structure', () => {
  assert.throws(() => injectNav('<html><body>no style block</body></html>', REPO_URL), /missing a <style> block or <body>/);
  assert.throws(() => injectNav('<style>x</style> no body', REPO_URL), /missing a <style> block or <body>/);
});

test('build-site refuses to wipe filesystem root', async () => {
  await assert.rejects(() => buildSite({ outDir: '/' }), /refusing to wipe unsafe output dir/);
});

test('resolveRepoUrl accepts string/object forms and throws a clear error when missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pages-repo-url-'));
  const write = (repository) =>
    writeFile(join(dir, 'package.json'), JSON.stringify(repository === undefined ? {} : { repository }), 'utf8');
  try {
    await write({ type: 'git', url: 'https://github.com/mfittko/dev-loops.git' });
    assert.equal(await resolveRepoUrl(dir), REPO_URL, 'object form: strips .git');

    await write('github:mfittko/dev-loops');
    assert.equal(await resolveRepoUrl(dir), REPO_URL, 'string shorthand normalizes to https URL');

    await write(undefined);
    await assert.rejects(() => resolveRepoUrl(dir), /has no repository\.url/, 'missing repository throws explicit error');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build-site refuses to wipe repoRoot itself', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'pages-repo-'));
  try {
    await assert.rejects(
      () => buildSite({ repoRoot, outDir: repoRoot }),
      /refusing to wipe unsafe output dir/,
    );
    // Nothing deleted: dir still exists.
    await stat(repoRoot); // throws if missing
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('build-site refuses repository-internal output directories without deleting them', async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'pages-internal-out-'));
  const docsDir = join(repoRoot, 'docs');
  const sentinel = join(docsDir, 'sentinel.txt');
  try {
    await mkdir(docsDir);
    await writeFile(sentinel, 'preserve me', 'utf8');
    await assert.rejects(() => buildSite({ repoRoot, outDir: docsDir }), /refusing to wipe unsafe output dir/);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test('build-site refuses a nonempty external directory it does not own', async () => {
  const out = await mkdtemp(join(tmpdir(), 'pages-unowned-'));
  const sentinel = join(out, 'sentinel.txt');
  try {
    await writeFile(sentinel, 'preserve me', 'utf8');
    await assert.rejects(() => buildSite({ outDir: out }), /refusing to wipe unowned output dir/);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve me');
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('build-site: a page renamed in the page table reaches its output and every nav link', async () => {
  const out = await mkdtemp(join(tmpdir(), 'pages-renamed-'));
  try {
    const pages = PAGES.map((page) => (page.file === 'finding-the-flow.html' ? { ...page, outFile: 'flow.html', navLabel: 'Flow' } : page));
    const { files } = await buildSite({ outDir: out, pages });
    assert.ok(files.includes('flow.html') && !files.includes('finding-the-flow.html'));
    await stat(join(out, 'flow.html'));
    // One page per injectNav call: landing, article, state atlas.
    for (const name of ['index.html', 'dev-loops-deep-dive.html', 'state-atlas.html']) {
      const html = await readFile(join(out, name), 'utf8');
      assert.ok(html.includes('<a href="flow.html">Flow</a>'), name);
      assert.ok(!html.includes('href="finding-the-flow.html"'), name);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('build-site reuses an external directory only after marking it as owned', async () => {
  const out = await mkdtemp(join(tmpdir(), 'pages-owned-'));
  try {
    await buildSite({ outDir: out });
    await buildSite({ outDir: out });
    assert.equal(await readFile(join(out, '.dev-loops-pages-output'), 'utf8'), 'owned by scripts/pages/build-site.mjs\n');
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('build-site resolves an external parent symlink before allowing deletion', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'pages-symlink-parent-'));
  const link = join(parent, 'repo-link');
  try {
    await symlink(process.cwd(), link, 'dir');
    await assert.rejects(() => buildSite({ outDir: join(link, 'docs') }), /refusing to wipe unsafe output dir/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('Pages output relationship guard uses Windows containment semantics', () => {
  assert.throws(
    () => assertSafeOutputRelationship('C:\\repo', 'C:\\repo\\docs', win32),
    /refusing to wipe unsafe output dir/,
  );
  assert.throws(
    () => assertSafeOutputRelationship('C:\\repo', 'C:\\', win32),
    /refusing to wipe unsafe output dir/,
  );
  assert.doesNotThrow(() => assertSafeOutputRelationship('C:\\repo', 'D:\\preview', win32));
});

test('Pages output targets reject cross-family collisions', () => {
  assert.doesNotThrow(() => assertUniquePublishTargets(['index.html', 'deck.html', 'assets/runtime.js']));
  assert.throws(() => assertUniquePublishTargets(['index.html', 'deck.html', 'index.html']), /duplicate Pages output target index\.html/);
  assert.throws(() => assertUniquePublishTargets(['index.html', 'sub/../index.html']), /unsafe Pages output target/);
  assert.throws(() => assertUniquePublishTargets(['index.html', '../outside.html']), /unsafe Pages output target/);
  assert.throws(() => assertUniquePublishTargets(['assets', 'assets/runtime.js']), /duplicate Pages output target/);
});
