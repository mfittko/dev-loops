import { test } from 'bun:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';

import {
  buildNamedUiStateArtifactPaths,
  captureNamedUiState,
  launchWebkit,
  normalizeUiStateSegment,
  normalizeViewportSegment,
  normalizeInteractionSegment,
  PLAYWRIGHT_MISSING_MESSAGE,
  WEBKIT_MISSING_MESSAGE,
} from '../playwright/harness/webkit-smoke-harness.mjs';
import { STOP_REASON_MAX_CHARS, defaultRunAxe, toStopReason } from '../../scripts/loop/ui-review-capture.mts';
import { withTempDir } from '../_helpers.mjs';
import { ConfigLoadFailedError } from '@dev-loops/core/config';

const captureIn = (dir, overrides) => captureNamedUiState({
  page: { async screenshot() {} },
  outputDir: dir,
  sliceId: 'inspect-run-viewer',
  ...overrides,
});

test('normalizeUiStateSegment collapses UI state names into stable path segments', () => {
  assert.equal(normalizeUiStateSegment(' Current PR / Dashboard '), 'current-pr-dashboard');
  assert.equal(normalizeUiStateSegment('100% zoom'), '100-zoom');
  assert.equal(normalizeUiStateSegment('a__b'), 'a-b');
  assert.throws(() => normalizeUiStateSegment('!!!'), /must contain at least one/i);
});

test('normalizeViewportSegment encodes dimensions/breakpoints and rejects malformed descriptors', () => {
  assert.equal(normalizeViewportSegment(undefined), 'default');
  assert.equal(normalizeViewportSegment(null), 'default');
  assert.equal(normalizeViewportSegment({ width: 1280, height: 800 }), 'w1280h800');
  assert.equal(normalizeViewportSegment('Mobile Small'), 'mobile-small');
  assert.throws(() => normalizeViewportSegment({ width: 0, height: 800 }), /positive integer/i);
  assert.throws(() => normalizeViewportSegment({ width: 1280.5, height: 800 }), /positive integer/i);
  assert.throws(() => normalizeViewportSegment(1280), /object or a named breakpoint/i);
});

test('normalizeInteractionSegment defaults to none and rejects unknown interaction states', () => {
  assert.equal(normalizeInteractionSegment(undefined), 'none');
  assert.equal(normalizeInteractionSegment('Focus'), 'focus');
  assert.equal(normalizeInteractionSegment(' hover '), 'hover');
  assert.equal(normalizeInteractionSegment('error'), 'error');
  assert.throws(() => normalizeInteractionSegment('pressed'), /must be one of/i);
});

test('buildNamedUiStateArtifactPaths derives deterministic screenshot and state paths', () => {
  const paths = buildNamedUiStateArtifactPaths({
    outputDir: 'test-results/ui-smoke/inspect-run-viewer',
    sliceId: 'inspect-run-viewer',
    stateName: 'Current PR dashboard',
  });

  assert.equal(paths.stateSlug, 'current-pr-dashboard-default-none');
  assert.equal(paths.viewport, 'default');
  assert.equal(paths.interactionState, 'none');
  assert.equal(paths.artifactDir, path.join('test-results/ui-smoke/inspect-run-viewer', 'named-states', 'current-pr-dashboard-default-none'));
  assert.equal(paths.screenshotPath, path.join(paths.artifactDir, 'screenshot.png'));
  assert.equal(paths.statePath, path.join(paths.artifactDir, 'state.json'));
  assert.equal(paths.snapshotPath, path.join(paths.artifactDir, 'snapshot.json'));
  assert.equal(paths.axePath, path.join(paths.artifactDir, 'axe.json'));
  assert.equal(paths.consolePath, path.join(paths.artifactDir, 'console.json'));
});

test('buildNamedUiStateArtifactPaths gives distinct dirs for viewport- or interaction-only differences', () => {
  const base = { outputDir: 'out', sliceId: 'inspect-run-viewer', stateName: 'Current PR dashboard' };
  const desktop = buildNamedUiStateArtifactPaths({ ...base, viewport: { width: 1280, height: 800 } });
  const mobile = buildNamedUiStateArtifactPaths({ ...base, viewport: { width: 375, height: 667 } });
  const error = buildNamedUiStateArtifactPaths({ ...base, viewport: { width: 1280, height: 800 }, interactionState: 'error' });

  assert.equal(desktop.stateSlug, 'current-pr-dashboard-w1280h800-none');
  assert.equal(mobile.stateSlug, 'current-pr-dashboard-w375h667-none');
  assert.equal(error.stateSlug, 'current-pr-dashboard-w1280h800-error');
  // Differ only by viewport → distinct dirs. Differ only by interaction → distinct dirs.
  assert.notEqual(desktop.artifactDir, mobile.artifactDir);
  assert.notEqual(desktop.artifactDir, error.artifactDir);
});

test('captureNamedUiState writes the deterministic screenshot and state artifact bundle', async () => {
  await withTempDir(async (tempDir) => {
    const screenshots = [];
    const snapshotCalls = [];
    const axeResults = { violations: [{ id: 'color-contrast', impact: 'serious' }], passes: [], incomplete: [], inapplicable: [] };
    const consoleReport = { consoleErrors: [{ message: 'TypeError: boom', stack: 'TypeError: boom\n    at app.js:1' }], failedRequests: [{ kind: 'error-response', url: 'http://app/save', status: 500 }] };

    const artifact = await captureNamedUiState({
      page: {
        async screenshot(options) {
          screenshots.push(options);
        },
        locator: (selector) => ({
          async ariaSnapshot(options) {
            snapshotCalls.push({ selector, options });
            return '- heading "Runs" [box=1,2,3,4]\n- text: two';
          },
        }),
      },
      runAxe: async () => axeResults,
      captureConsole: async () => consoleReport,
      testInfo: {
        config: { outputDir: tempDir },
        project: { name: 'webkit', outputDir: tempDir },
        title: 'viewer smoke generates named artifacts',
        file: 'test/playwright/inspect-run-viewer.spec.mjs',
      },
      sliceId: 'inspect-run-viewer',
      stateName: 'Current PR dashboard',
      viewport: { width: 1280, height: 800 },
      interactionState: 'error',
      metadata: {
        reviewHint: 'Use this state for the initial dashboard pass.',
        fixture: 'makeInspectionSnapshot',
        route: '/',
      },
    });

    assert.equal(screenshots.length, 1);
    assert.equal(screenshots[0].path, artifact.screenshotPath);
    assert.equal(screenshots[0].fullPage, true);
    await stat(artifact.artifactDir);

    const stateJson = JSON.parse(await readFile(artifact.statePath, 'utf8'));
    assert.equal(stateJson.schemaVersion, 5);
    assert.equal(stateJson.artifactType, 'named-ui-state');
    assert.equal(stateJson.validationLevel, 'deterministic-smoke');
    assert.equal(stateJson.sliceId, 'inspect-run-viewer');
    assert.equal(stateJson.stateName, 'Current PR dashboard');
    assert.equal(stateJson.stateSlug, 'current-pr-dashboard-w1280h800-error');
    assert.equal(stateJson.viewport, 'w1280h800');
    assert.equal(stateJson.interactionState, 'error');
    assert.equal(stateJson.runId, 'inspect-run-viewer-current-pr-dashboard-w1280h800-error-webkit');
    assert.equal(stateJson.projectName, 'webkit');
    assert.equal(stateJson.artifacts.screenshot.fileName, 'screenshot.png');
    assert.equal(stateJson.artifacts.screenshot.relativePath, 'screenshot.png');
    assert.equal(stateJson.artifacts.state.fileName, 'state.json');
    assert.equal(stateJson.artifacts.state.relativePath, 'state.json');
    assert.equal(stateJson.artifacts.snapshot.fileName, 'snapshot.json');
    assert.equal(stateJson.artifacts.snapshot.relativePath, 'snapshot.json');
    assert.equal(stateJson.artifacts.axe.fileName, 'axe.json');
    assert.equal(stateJson.artifacts.axe.relativePath, 'axe.json');
    assert.equal(stateJson.artifacts.console.fileName, 'console.json');
    assert.equal(stateJson.artifacts.console.relativePath, 'console.json');
    assert.equal(stateJson.metadata.fixture, 'makeInspectionSnapshot');
    assert.equal(stateJson.metadata.route, '/');
    assert.match(stateJson.capturedAt, /^\d{4}-\d{2}-\d{2}T/);

    assert.equal(artifact.snapshotPath, path.join(artifact.artifactDir, 'snapshot.json'));
    const snapshotJson = JSON.parse(await readFile(artifact.snapshotPath, 'utf8'));
    assert.deepEqual(snapshotJson, ['- heading "Runs" [box=1,2,3,4]', '- text: two']);
    assert.deepEqual(snapshotCalls, [{ selector: 'body', options: { boxes: true, timeout: 5000 } }]);
    assert.equal(Object.hasOwn(artifact, 'snapshotSkipReason'), false);

    assert.equal(artifact.axePath, path.join(artifact.artifactDir, 'axe.json'));
    const axeJson = JSON.parse(await readFile(artifact.axePath, 'utf8'));
    assert.deepEqual(axeJson, axeResults);

    assert.equal(artifact.consolePath, path.join(artifact.artifactDir, 'console.json'));
    const consoleJson = JSON.parse(await readFile(artifact.consolePath, 'utf8'));
    assert.deepEqual(consoleJson, consoleReport);
  });
});

test('captureNamedUiState fails closed on a within-run duplicate slug instead of overwriting', async () => {
  await withTempDir(async (tempDir) => {
    const first = await captureIn(tempDir, { stateName: 'Current PR dashboard' });

    // A second, logically distinct state that normalizes to the same slug must
    // fail closed at capture time — before it can overwrite the first on disk.
    await assert.rejects(
      captureIn(tempDir, { stateName: 'Current PR / Dashboard' }),
      /duplicate named ui state slug/i,
    );

    // The first state's artifacts are intact (not clobbered by the rejected capture).
    const stateJson = JSON.parse(await readFile(first.statePath, 'utf8'));
    assert.equal(stateJson.stateName, 'Current PR dashboard');
    assert.equal(stateJson.stateSlug, 'current-pr-dashboard-default-none');
  });
});

test('captureNamedUiState allows the SAME state name to re-capture the same statePath (Playwright retry)', async () => {
  await withTempDir(async (tempDir) => {
    // A Playwright retry re-runs the test in the same reused worker process and,
    // because resolvedOutputDir prefers the retry-STABLE testInfo.project.outputDir,
    // re-captures the SAME stateName to the SAME statePath. That is a legitimate
    // overwrite and must NOT trip the duplicate-slug guard.
    const first = await captureIn(tempDir, { stateName: 'Current PR dashboard' });
    const retried = await captureIn(tempDir, { stateName: 'Current PR dashboard' });

    assert.equal(retried.statePath, first.statePath);
    const stateJson = JSON.parse(await readFile(retried.statePath, 'utf8'));
    assert.equal(stateJson.stateName, 'Current PR dashboard');
    assert.equal(stateJson.stateSlug, 'current-pr-dashboard-default-none');
  });
});

test('captureNamedUiState normalizes undefined metadata contract keys to null', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, {
      stateName: 'Metadata defaults',
      metadata: {
        fixture: undefined,
        route: undefined,
        reviewHint: undefined,
      },
    });

    const stateJson = JSON.parse(await readFile(artifact.statePath, 'utf8'));
    assert.equal(Object.hasOwn(stateJson.metadata, 'fixture'), true);
    assert.equal(Object.hasOwn(stateJson.metadata, 'route'), true);
    assert.equal(Object.hasOwn(stateJson.metadata, 'reviewHint'), true);
    assert.equal(stateJson.metadata.fixture, null);
    assert.equal(stateJson.metadata.route, null);
    assert.equal(stateJson.metadata.reviewHint, null);
  });
});

test('captureNamedUiState accepts an explicit outputDir without testInfo metadata', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, { stateName: 'Fallback only' });

    const stateJson = JSON.parse(await readFile(artifact.statePath, 'utf8'));
    assert.equal(stateJson.projectName, null);
    assert.equal(stateJson.testTitle, null);
    assert.equal(stateJson.testFile, null);
    assert.equal(stateJson.validationLevel, 'deterministic-smoke');
    assert.equal(stateJson.metadata.fixture, null);
    assert.equal(stateJson.metadata.route, null);
    assert.equal(stateJson.metadata.reviewHint, null);
  });
});

test('captureNamedUiState emits snapshot.json as an empty array for an empty accessibility tree', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, {
      page: {
        async screenshot() {},
        locator: () => ({ async ariaSnapshot() { return ''; } }),
      },
      stateName: 'No accessible tree',
    });

    assert.equal(await readFile(artifact.snapshotPath, 'utf8'), '[]\n');
    assert.equal(Object.hasOwn(artifact, 'snapshotSkipReason'), false);

    const stateJson = JSON.parse(await readFile(artifact.statePath, 'utf8'));
    assert.equal(stateJson.artifacts.snapshot.fileName, 'snapshot.json');
    assert.equal(stateJson.artifacts.snapshot.relativePath, 'snapshot.json');
  });
});

test('captureNamedUiState states a snapshot skip reason when the page has no snapshot method', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, { stateName: 'No accessibility API' });
    const snapshot = JSON.parse(await readFile(artifact.snapshotPath, 'utf8'));
    assert.equal(snapshot.skipped, true);
    assert.match(snapshot.reason, /^snapshot: /);
    assert.equal(artifact.snapshotSkipReason, snapshot.reason);
  });
});

test('captureNamedUiState emits axe.json with a stated skip when axe cannot run', async () => {
  await withTempDir(async (tempDir) => {
    // axe is best-effort: a mock page (or a browser build without the runner)
    // throws inside the axe runner; capture falls back to a deterministic JSON
    // null rather than crashing the whole capture. The default runner is used
    // here (no injection), which dynamic-imports @axe-core/playwright and then
    // fails against the mock page.
    const artifact = await captureIn(tempDir, { stateName: 'No axe run' });
    // Never a bare null: axe.json states why (resolved-but-throwing against the
    // mock page, or unresolvable) so the review does not read as "axe found nothing".
    const axe = JSON.parse(await readFile(artifact.axePath, 'utf8'));
    assert.equal(axe.skipped, true);
    assert.match(axe.reason, /^axe: /);
  });
});

test('captureNamedUiState emits axe.json with a stated skip when the injected runner throws', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, {
      stateName: 'Throwing axe runner',
      runAxe: async () => { throw new Error('axe unsupported'); },
    });
    assert.deepEqual(JSON.parse(await readFile(artifact.axePath, 'utf8')), { skipped: true, reason: 'axe: runner failed: axe unsupported' });
  });
});

test('captureNamedUiState passes repoRoot to an injected runAxe', async () => {
  await withTempDir(async (tempDir) => {
    let seen;
    await captureIn(tempDir, {
      stateName: 'Axe root',
      repoRoot: '/some/worktree',
      runAxe: async (_page, root) => { seen = root; return { violations: [] }; },
    });
    assert.equal(seen, '/some/worktree');
  });
});

// AC3: @axe-core/playwright installed only in the reviewed worktree (a global
// dev-loops install has no copy) is resolved from <worktree>/package.json.
test('defaultRunAxe resolves @axe-core/playwright from the reviewed worktree', async () => {
  const wt = await stubRepoRoot({
    'package.json': '{"name":"fixture"}',
    'node_modules/@axe-core/playwright/package.json': '{"name":"@axe-core/playwright","main":"index.js"}',
    'node_modules/@axe-core/playwright/index.js': 'class AxeBuilder { constructor(o) { this.page = o.page; } async analyze() { return { violations: [{ id: "from-worktree" }] }; } }\nmodule.exports = { default: AxeBuilder };',
  });
  try {
    const result = await defaultRunAxe({}, wt);
    assert.deepEqual(result, { violations: [{ id: 'from-worktree' }] });
  } finally {
    await rm(wt, { recursive: true, force: true });
  }
});

// AC4: a resolved-but-throwing analyze states its reason.
test('defaultRunAxe states the reason when a resolved analyze throws', async () => {
  const wt = await stubRepoRoot({
    'package.json': '{"name":"fixture"}',
    'node_modules/@axe-core/playwright/package.json': '{"name":"@axe-core/playwright","main":"index.js"}',
    'node_modules/@axe-core/playwright/index.js': 'class AxeBuilder { async analyze() { throw new Error("page closed"); } }\nmodule.exports = { default: AxeBuilder };',
  });
  try {
    assert.deepEqual(await defaultRunAxe({}, wt), { skipped: true, reason: 'axe: analyze failed: page closed' });
  } finally {
    await rm(wt, { recursive: true, force: true });
  }
});

// AC4: when the package is resolvable nowhere, the skip says so (never null).
test('defaultRunAxe states a skip when @axe-core/playwright resolves nowhere', async () => {
  const wt = await stubRepoRoot({ 'package.json': '{"name":"fixture"}' });
  try {
    const noFallback = async () => { throw new Error('not found'); };
    assert.deepEqual(await defaultRunAxe({}, wt, noFallback), { skipped: true, reason: `axe: @axe-core/playwright not resolvable from ${wt} or dev-loops` });
  } finally {
    await rm(wt, { recursive: true, force: true });
  }
});

test('captureNamedUiState emits console.json as JSON null when no capture seam is provided', async () => {
  await withTempDir(async (tempDir) => {
    // A plain smoke installs no console capture: this harness never listens on
    // its own (the drive owns the single walk-level buffer), so console.json is a
    // deterministic JSON null rather than skipped.
    const artifact = await captureIn(tempDir, { stateName: 'No console capture' });
    assert.equal(await readFile(artifact.consolePath, 'utf8'), 'null\n');
  });
});

test('captureNamedUiState emits console.json as JSON null when the injected capture seam throws', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, {
      stateName: 'Throwing console capture',
      captureConsole: async () => { throw new Error('slice failed'); },
    });
    assert.equal(await readFile(artifact.consolePath, 'utf8'), 'null\n');
  });
});

test('captureNamedUiState states the headline of a throwing snapshot call without its call log', async () => {
  await withTempDir(async (tempDir) => {
    const artifact = await captureIn(tempDir, {
      page: {
        async screenshot() {},
        locator: () => ({ async ariaSnapshot() { throw new Error('Timeout 5000ms exceeded.\nCall log:\n  - waiting\n  - locator resolved to <button>sudo delete</button>'); } }),
      },
      stateName: 'Throwing accessibility API',
    });
    const written = JSON.parse(await readFile(artifact.snapshotPath, 'utf8'));
    assert.doesNotMatch(written.reason, /sudo|<button>/);
    assert.deepEqual(written, { skipped: true, reason: 'snapshot: Timeout 5000ms exceeded.' });
  });
});

// Playwright is an optional peer dependency, so both ways it can be missing must
// surface a stated install instruction rather than a module-resolution stack
// trace or an opaque launch error. Imported through the harness re-export, which
// also proves the shipped adapter module stays reachable from the suite.
// Pin the message's CONTENT against literals. `assert.equal(err.message,
// PLAYWRIGHT_MISSING_MESSAGE)` alone is self-referential — it compares the
// constant to itself, so deleting half the remedy from the constant keeps every
// test green.
test('PLAYWRIGHT_MISSING_MESSAGE names both remedies and survives stopReason truncation', () => {
  assert.match(PLAYWRIGHT_MISSING_MESSAGE, /npm install --save-dev @playwright\/test/);
  assert.match(PLAYWRIGHT_MISSING_MESSAGE, /npx playwright install webkit/);
  // Stop reasons are capped, so an overlong message would lose its tail — which
  // is where the commands are.
  assert.ok(PLAYWRIGHT_MISSING_MESSAGE.length <= STOP_REASON_MAX_CHARS, 'must survive the stop-reason cap');
  assert.ok(WEBKIT_MISSING_MESSAGE.length <= STOP_REASON_MAX_CHARS, 'must survive the stop-reason cap');
});

test('toStopReason collapses a multi-line error instead of keeping only its first line', () => {
  // Playwright's missing-host-libraries error puts the remedy on a later line;
  // first-line-only would report the problem and drop the fix.
  const hostDeps = new Error(
    'browserType.launch: Host system is missing dependencies to run browsers. Please install them with the following command:\n  sudo npx playwright install-deps',
  );
  const reason = toStopReason(hostDeps);
  assert.ok(!reason.includes('\n'), 'stop reasons are one line');
  assert.match(reason, /Host system is missing dependencies/);
  assert.match(reason, /sudo npx playwright install-deps/, 'the remedy survives the collapse');
});

test('toStopReason bounds a pathological error and does not re-embed the broad playwright remedy', () => {
  assert.equal(toStopReason(new Error('x'.repeat(5000))).length, STOP_REASON_MAX_CHARS);
  // WEBKIT_MISSING_MESSAGE deliberately narrows to `install webkit`; appending a
  // cause that says `npx playwright install` would undo that narrowing.
  const wrapped = new Error(WEBKIT_MISSING_MESSAGE, {
    cause: new Error("Executable doesn't exist at /x/pw_run.sh\nPlease run: npx playwright install"),
  });
  const reason = toStopReason(wrapped);
  assert.equal(reason, WEBKIT_MISSING_MESSAGE);
  assert.doesNotMatch(reason, /playwright install$/);
});

test('toStopReason keeps the settings file and the repair of a long multi-line config refusal', () => {
  const refusal = new ConfigLoadFailedError({ errors: [`.devloops.yaml: Invalid YAML: ${'x'.repeat(400)}\n\ngates: [\n^`] });
  const reason = toStopReason(refusal);
  assert.match(reason, /\.devloops\.yaml/);
  assert.ok(reason.endsWith(refusal.recovery), reason);
  assert.ok(reason.length <= STOP_REASON_MAX_CHARS);
});

test('toStopReason appends the cause for the missing-package wrapper — the path a consumer actually hits', () => {
  // This is the composed string the drive envelope really shows when Playwright
  // is absent, and it was previously asserted nowhere.
  const reason = toStopReason(
    new Error(PLAYWRIGHT_MISSING_MESSAGE, { cause: new Error("Cannot find package '@playwright/test' imported from /x/y.mjs") }),
  );
  assert.match(reason, /npm install --save-dev @playwright\/test/);
  assert.match(reason, /npx playwright install webkit/);
  assert.match(reason, /Cannot find package/, 'the underlying cause is kept, not discarded');
});

test('toStopReason closes the parenthesis for a multi-line MODULE_NOT_FOUND cause', () => {
  const reason = toStopReason(
    new Error(PLAYWRIGHT_MISSING_MESSAGE, {
      cause: new Error("Cannot find module '@playwright/test'\nRequire stack:\n- /wt/noop.js"),
    }),
  );
  assert.match(reason, /\(Cannot find module '@playwright\/test'\)$/);
  assert.match(reason, /npm install --save-dev @playwright\/test/);
  assert.match(reason, /npx playwright install webkit/);
});

test('toStopReason keeps remedy lines but drops page-derived call-log noise', () => {
  // The collapse exists for remedies on later lines; it must not become a
  // channel for selectors and element markup from the app under test.
  const reason = toStopReason(new Error([
    'locator.click: Timeout exceeded',
    'Call log:',
    '  - waiting for locator("#submit")',
    '  - <input value="hunter2" name="password"/> resolved to visible',
  ].join('\n')));
  assert.match(reason, /Timeout exceeded/);
  assert.doesNotMatch(reason, /hunter2/);
  assert.doesNotMatch(reason, /Call log/);
});

test('toStopReason is total for a thrown non-Error', () => {
  // It runs inside handlers that owe the caller a structured envelope, so it
  // must never be the thing that throws.
  assert.equal(toStopReason({ message: 42 }), '42');
  assert.equal(toStopReason('plain string'), 'plain string');
  assert.equal(toStopReason(undefined), 'undefined');
});

test('launchWebkit does not mislabel a transitive resolution failure inside an installed Playwright', async () => {
  // The realistic corrupt-install shape. Node names the UNRESOLVED specifier
  // first and the IMPORTER second — and the importer path contains
  // "@playwright/test", so a substring test would wrongly report the package as
  // missing and tell the consumer to install what they already have.
  const transitive = Object.assign(
    new Error("Cannot find package 'playwright-core' imported from /app/node_modules/@playwright/test/index.mjs"),
    { code: 'ERR_MODULE_NOT_FOUND' },
  );
  await assert.rejects(
    () => launchWebkit({ importPlaywright: () => Promise.reject(transitive) }),
    (err) => {
      assert.equal(err, transitive, 'the real cause is rethrown, not replaced');
      return true;
    },
  );
});

test('launchWebkit reports a missing @playwright/test package with install instructions', async () => {
  // The two codes a dynamic import of a bare specifier can actually produce:
  // absent, and present-but-with-no-"."-export (verified against Node).
  for (const code of ['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED']) {
    const absent = Object.assign(new Error("Cannot find package '@playwright/test'"), { code });
    await assert.rejects(
      () => launchWebkit({ importPlaywright: () => Promise.reject(absent) }),
      (err) => {
        assert.equal(err.message, `${PLAYWRIGHT_MISSING_MESSAGE} (in ${path.resolve(process.cwd())})`, `code ${code} should report the package as missing`);
        assert.equal(err.cause, absent, 'the original resolution error is preserved as cause');
        return true;
      },
    );
  }
});

async function stubRepoRoot(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'launch-webkit-root-'));
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body);
  }
  return root;
}

test('launchWebkit loads @playwright/test from the repoRoot node_modules by default', async () => {
  const root = await stubRepoRoot({
    'node_modules/@playwright/test/package.json': JSON.stringify({ name: '@playwright/test', main: 'index.js' }),
    'node_modules/@playwright/test/index.js': "module.exports = { webkit: { launch: async () => ({ id: 'worktree-browser' }) } };",
  });
  try {
    assert.deepEqual(await launchWebkit({ repoRoot: root }), { id: 'worktree-browser' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('launchWebkit names @playwright/test, the worktree path and the install command when repoRoot lacks it', async () => {
  const root = await stubRepoRoot({ 'package.json': '{}' });
  try {
    await assert.rejects(() => launchWebkit({ repoRoot: root }), (err) => {
      assert.match(err.message, /@playwright\/test/);
      assert.ok(err.message.includes(root), 'the worktree path is named');
      assert.match(err.message, /npm install --save-dev @playwright\/test/);
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('launchWebkit keeps the own error of a resolvable @playwright/test whose dependency is missing', async () => {
  const root = await stubRepoRoot({
    'node_modules/@playwright/test/package.json': JSON.stringify({ name: '@playwright/test', main: 'index.js' }),
    'node_modules/@playwright/test/index.js': "require('playwright-core-not-installed');",
  });
  try {
    await assert.rejects(() => launchWebkit({ repoRoot: root }), (err) => {
      assert.equal(err.code, 'MODULE_NOT_FOUND');
      assert.match(err.message, /playwright-core-not-installed/);
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('launchWebkit does not mislabel an installed-but-broken @playwright/test as missing', async () => {
  // A throw during module evaluation (corrupt install, bad native binding) is
  // not a resolution failure — telling the user to install what they already
  // have would hide the real cause.
  const broken = new SyntaxError('Unexpected token in @playwright/test');
  await assert.rejects(
    () => launchWebkit({ importPlaywright: () => Promise.reject(broken) }),
    (err) => {
      assert.equal(err, broken);
      return true;
    },
  );
});

test('launchWebkit reports a resolvable module with no webkit export instead of an opaque TypeError', async () => {
  await assert.rejects(
    () => launchWebkit({ importPlaywright: () => Promise.resolve({}) }),
    (err) => {
      assert.equal(err.message, PLAYWRIGHT_MISSING_MESSAGE);
      assert.doesNotMatch(err.message, /undefined/i);
      return true;
    },
  );
});

test('launchWebkit leaves the missing-host-dependencies error intact', async () => {
  // Playwright's host-deps failure also contains the words "playwright install"
  // (it instructs `npx playwright install-deps`). Rewriting it to "install
  // webkit" would give a Linux/container consumer the wrong remedy and discard
  // the list of missing libraries.
  const hostDeps = new Error(
    'browserType.launch: Host system is missing dependencies to run browsers. Please install them with the following command:\n  sudo npx playwright install-deps',
  );
  await assert.rejects(
    () => launchWebkit({ importPlaywright: () => Promise.resolve({ webkit: { launch: () => Promise.reject(hostDeps) } }) }),
    (err) => {
      assert.equal(err, hostDeps, 'the host-deps error is rethrown unmasked');
      assert.match(err.message, /install-deps/);
      return true;
    },
  );
});

test('launchWebkit reports a missing WebKit binary and names webkit specifically', async () => {
  // Playwright's own message says `npx playwright install`, which downloads every
  // browser; the wrapper narrows it to the one browser the stages launch.
  const importPlaywright = () => Promise.resolve({
    webkit: { launch: () => Promise.reject(new Error("browserType.launch: Executable doesn't exist at /x/webkit-1/pw_run.sh")) },
  });
  await assert.rejects(
    () => launchWebkit({ importPlaywright }),
    (err) => {
      assert.equal(err.message, WEBKIT_MISSING_MESSAGE);
      assert.match(err.message, /playwright install webkit/);
      assert.match(err.cause?.message ?? '', /Executable doesn't exist/, 'the original launch error is preserved as cause');
      return true;
    },
  );
});

test('launchWebkit rethrows an unrelated launch failure unmasked', async () => {
  const importPlaywright = () => Promise.resolve({
    webkit: { launch: () => Promise.reject(new Error('connection refused by sandbox')) },
  });
  await assert.rejects(() => launchWebkit({ importPlaywright }), /connection refused by sandbox/);
});

test('launchWebkit returns the browser and always launches headless', async () => {
  const launched = [];
  const importPlaywright = () => Promise.resolve({
    webkit: { launch: (opts) => { launched.push(opts); return Promise.resolve({ id: 'browser' }); } },
  });
  assert.deepEqual(await launchWebkit({ importPlaywright }), { id: 'browser' });
  // Strict stub: an unexpected extra launch call would fail this.
  assert.deepEqual(launched, [{ headless: true }]);
});

// AC3 input form: a relative worktree path must still resolve from the worktree.
test('defaultRunAxe resolves @axe-core/playwright from a relative worktree path', async () => {
  // The fixture lives in os.tmpdir(); the path handed over stays relative to cwd (it climbs out of the checkout).
  const wt = await mkdtemp(path.join(os.tmpdir(), 'tmp-ui-axe-rel-'));
  try {
    const pkgDir = path.join(wt, 'node_modules', '@axe-core', 'playwright');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(wt, 'package.json'), '{"name":"fixture"}');
    await writeFile(path.join(pkgDir, 'package.json'), '{"name":"@axe-core/playwright","main":"index.js"}');
    await writeFile(path.join(pkgDir, 'index.js'), 'class AxeBuilder { async analyze() { return { violations: [{ id: "relative" }] }; } }\nmodule.exports = { default: AxeBuilder };');
    const noFallback = async () => { throw new Error('not found'); };
    assert.deepEqual(await defaultRunAxe({}, path.relative(process.cwd(), wt), noFallback), { violations: [{ id: 'relative' }] });
  } finally {
    await rm(wt, { recursive: true, force: true });
  }
});
