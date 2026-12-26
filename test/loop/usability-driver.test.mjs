import assert from "node:assert/strict";
import { afterAll as after, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { openUsabilityTester, profileDirFor } from "../../scripts/loop/usability-driver.mjs";
import { defaultRunAxe, launchWebkit } from "../../scripts/loop/ui-review-capture.mjs";

const tempRoots = [];
after(() => { for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "usab-drv-"));
  tempRoots.push(dir);
  return dir;
};

const APP = "http://127.0.0.1:4999/";

function fakeBrowser({ preflight = { quota: 100, usage: 1 } } = {}) {
  const seen = { launches: [], gotos: [], shots: [], closed: 0, viewports: [] };
  let viewport = { width: 390, height: 844 };
  const page = {
    route: async () => {},
    unroute: async () => {},
    goto: async (url) => { seen.gotos.push(url); },
    evaluate: async (fn, arg) => (arg?.bytes ? preflight : ""),
    screenshot: async (options) => { seen.shots.push(options); },
    locator: () => ({ ariaSnapshot: async () => "- main" }),
    viewportSize: () => viewport,
    setViewportSize: async (size) => { viewport = size; seen.viewports.push(size); },
  };
  const launch = async (options) => {
    seen.launches.push(options);
    return { pages: () => [page], close: async () => { seen.closed += 1; }, addInitScript: async () => {} };
  };
  return { seen, launch };
}

const open = (input, seams) => openUsabilityTester({
  provisionResult: { ok: true, worktreePath: input.worktreePath, boot: { ready: true, readyUrl: APP } },
  startUrl: APP,
  viewport: { width: 390, height: 844 },
  outputDir: tempDir(),
  ...input,
}, seams);

test("a start URL off the provisioned origin opens no browser and names the provisioned URL", async () => {
  const { seen, launch } = fakeBrowser();
  for (const startUrl of ["http://127.0.0.1:5000/", "http://localhost:4999/", `blob:${APP}x`, "not a url"]) {
    await assert.rejects(open({ worktreePath: tempDir(), startUrl }, { launch }), (err) => err.recovery.includes(APP), startUrl);
  }
  assert.equal(seen.launches.length, 0);
});

test("a provision result that is not ready, or whose worktree is gone, opens no browser", async () => {
  const { seen, launch } = fakeBrowser();
  const bad = [
    { ok: false, worktreePath: tempDir(), boot: { ready: true, readyUrl: APP } },
    { ok: true, worktreePath: tempDir(), boot: { ready: false, readyUrl: APP } },
    { ok: true, worktreePath: path.join(tempDir(), "gone"), boot: { ready: true, readyUrl: APP } },
  ];
  for (const provisionResult of bad) await assert.rejects(open({ provisionResult }, { launch }), /provision/u);
  assert.equal(seen.launches.length, 0);
});

test("the profile is the tester's own directory inside its worktree, and a symlinked tmp is refused", async () => {
  const { seen, launch } = fakeBrowser();
  const worktreePath = tempDir();
  const tester = await open({ worktreePath }, { launch });
  await tester.close();
  assert.equal(seen.launches[0].userDataDir, profileDirFor({ worktreePath }));
  assert.equal(readFileSync(path.join(profileDirFor({ worktreePath }), ".gitignore"), "utf8"), "*\n");

  const linked = tempDir();
  const shared = tempDir();
  mkdirSync(path.join(shared, "usability-profile"));
  symlinkSync(shared, path.join(linked, "tmp"));
  await assert.rejects(open({ worktreePath: linked }, { launch }), /outside the worktree/u);
  assert.equal(seen.launches.length, 1);
});

test("a refused Blob write or a full quota stops with a clear message and closes the browser", async () => {
  for (const [error, pattern] of [
    [{ name: "UnknownError", message: "Error preparing Blob" }, /refused the IndexedDB Blob write.*Error preparing Blob/u],
    [{ name: "QuotaExceededError", message: "full" }, /storage quota/u],
  ]) {
    const { seen, launch } = fakeBrowser({ preflight: { error } });
    await assert.rejects(open({ worktreePath: tempDir() }, { launch }), pattern);
    assert.equal(seen.closed, 1);
    assert.equal(seen.gotos.includes(APP), false);
  }
});

test("captures are viewport shots that keep the axe result and never overwrite", async () => {
  const { seen, launch } = fakeBrowser();
  const worktreePath = tempDir();
  const outputDir = tempDir();
  const runAxe = async () => ({ violations: [] });
  const tester = await open({ worktreePath, outputDir }, { launch, runAxe });
  const first = await tester.capture("home");
  const second = await tester.capture("home");
  await tester.captureZoom200("home");
  await tester.captureRootFont200("home");
  const summary = await tester.close();
  assert.equal(seen.shots.length, 4);
  assert.ok(seen.shots.every((s) => s.fullPage === false));
  assert.notEqual(first.artifactDir, second.artifactDir);
  assert.deepEqual(JSON.parse(readFileSync(first.axePath, "utf8")), { violations: [] });
  assert.equal(readFileSync(first.ariaPath, "utf8"), "- main\n");
  assert.equal(summary.axeSkipReason, null);
  assert.equal(summary.captures.length, 4);
  assert.deepEqual(seen.viewports, [{ width: 195, height: 422 }, { width: 390, height: 844 }]);

  const again = await open({ worktreePath, outputDir }, { launch, runAxe });
  const fifth = await again.capture("home");
  assert.match(path.basename(fifth.artifactDir), /^05-home-/u);
  await again.close();
});

test("with axe not installed, axe.json and the summary hold the skip reason", async () => {
  const { launch } = fakeBrowser();
  const absent = (page, repoRoot) => defaultRunAxe(page, repoRoot, async () => { throw new Error("absent"); });
  const tester = await open({ worktreePath: tempDir() }, { launch, runAxe: absent });
  const shot = await tester.capture("home");
  const summary = await tester.close();
  assert.match(summary.axeSkipReason, /@axe-core\/playwright not resolvable/u);
  assert.equal(JSON.parse(readFileSync(shot.axePath, "utf8")).skipped, true);
});

test("launchWebkit with a userDataDir launches a persistent headless context", async () => {
  const calls = [];
  const context = {};
  const result = await launchWebkit({
    userDataDir: "/profile",
    contextOptions: { viewport: { width: 1, height: 1 } },
    importPlaywright: () => ({ webkit: { launch: async () => {}, launchPersistentContext: async (...args) => { calls.push(args); return context; } } }),
  });
  assert.equal(result, context);
  assert.deepEqual(calls, [["/profile", { viewport: { width: 1, height: 1 }, headless: true }]]);
});
