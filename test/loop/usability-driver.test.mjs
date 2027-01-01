import assert from "node:assert/strict";
import { afterAll as after, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { openUsabilityTester, profileDirFor } from "../../scripts/loop/usability-driver.mts";
import { defaultRunAxe, launchWebkit } from "../../scripts/loop/ui-review-capture.mts";

const tempRoots = [];
after(() => { for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "usab-drv-"));
  tempRoots.push(dir);
  return dir;
};

const APP = "http://127.0.0.1:4999/";

function fakeBrowser({ preflight = { quota: 100, usage: 1 } } = {}) {
  const seen = { launches: [], gotos: [], shots: [], closed: 0, viewports: [], probeClosed: 0 };
  let viewport = { width: 390, height: 844 };
  const probePage = {
    route: async () => {},
    goto: async () => {},
    evaluate: async () => preflight,
    close: async () => { seen.probeClosed += 1; },
  };
  const page = {
    goto: async (url) => { seen.gotos.push(url); },
    evaluate: async () => "",
    click: async () => {},
    waitForSelector: async () => {},
    screenshot: async (options) => { seen.shots.push(options); },
    locator: () => ({ ariaSnapshot: async () => "- main" }),
    viewportSize: () => viewport,
    setViewportSize: async (size) => { viewport = size; seen.viewports.push(size); },
  };
  const launch = async (options) => {
    seen.launches.push(options);
    return { pages: () => [page], newPage: async () => probePage, close: async () => { seen.closed += 1; }, addInitScript: async () => {} };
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

  const linked = tempDir();
  const shared = tempDir();
  symlinkSync(shared, path.join(linked, "tmp"));
  await assert.rejects(open({ worktreePath: linked }, { launch }), /outside the worktree/u);
  assert.equal(seen.launches.length, 1);
  assert.deepEqual(readdirSync(shared), []); // refused before anything was created
});

test("a broken settings file of the target creates no profile and opens no browser", async () => {
  const { seen, launch } = fakeBrowser();
  const worktreePath = tempDir();
  writeFileSync(path.join(worktreePath, ".devloops"), "gates: [\n");
  await assert.rejects(open({ worktreePath }, { launch }), { code: "config_load_failed" });
  assert.equal(seen.launches.length, 0);
  assert.deepEqual(readdirSync(worktreePath), [".devloops"]);
});

test("an unreadable capture directory fails before a browser opens", async () => {
  const { seen, launch } = fakeBrowser();
  const outputDir = tempDir();
  writeFileSync(path.join(outputDir, "named-states"), "");
  await assert.rejects(open({ worktreePath: tempDir(), outputDir }, { launch }), /ENOTDIR/u);
  assert.equal(seen.launches.length, 0);
});

test("the storage preflight runs in a temporary page that is closed", async () => {
  const { seen, launch } = fakeBrowser();
  const tester = await open({ worktreePath: tempDir() }, { launch });
  await tester.close();
  assert.equal(seen.probeClosed, 1);
  assert.deepEqual(seen.gotos, [APP]);
});

test("login submits credentials only to a login URL on the provisioned origin", async () => {
  const recipe = (loginUrl) => `version: 1\nuiReview:\n  login:\n    loginUrl: ${loginUrl}\n    submitSelector: "#go"\n    successSelector: "#ok"\n`;
  for (const [loginUrl, allowed] of [["http://127.0.0.1:5000/login", false], [`${APP}login`, true]]) {
    const { seen, launch } = fakeBrowser();
    const worktreePath = tempDir();
    writeFileSync(path.join(worktreePath, ".devloops"), recipe(loginUrl));
    const tester = await open({ worktreePath }, { launch });
    if (allowed) {
      assert.equal((await tester.login()).ok, true);
    } else {
      await assert.rejects(tester.login(), (err) => /^login URL/u.test(err.message) && /uiReview\.login\.loginUrl.*http:\/\/127\.0\.0\.1:4999/u.test(err.recovery));
    }
    assert.equal(seen.gotos.includes(loginUrl), allowed);
    await tester.close();
  }
});

test("a refused Blob write or a full quota stops with a clear message and closes the browser", async () => {
  const renew = /^remove this tester with `loop ui-review-teardown .*--confirm`, run usability-provision again/u;
  for (const [error, pattern, recovery] of [
    [{ name: "UnknownError", message: "Error preparing Blob" }, /refused the IndexedDB Blob write.*Error preparing Blob/u, renew],
    [{ name: "TimeoutError", message: "no answer" }, /TimeoutError: no answer/u, renew],
    [{ name: "QuotaExceededError", message: "full" }, /storage quota/u, /^free disk space, then run the tester again$/u],
  ]) {
    const { seen, launch } = fakeBrowser({ preflight: { error } });
    await assert.rejects(open({ worktreePath: tempDir() }, { launch }), (err) => pattern.test(err.message) && recovery.test(err.recovery));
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
  assert.ok(summary.captures.every((c) => c.axeSkipReason === null));
  assert.equal(summary.captures.length, 4);
  assert.deepEqual(seen.viewports, [{ width: 195, height: 422 }, { width: 390, height: 844 }]);

  const again = await open({ worktreePath, outputDir }, { launch, runAxe });
  const fifth = await again.capture("home");
  assert.match(path.basename(fifth.artifactDir), /^05-home-/u);
  await again.close();
});

test("the summary names each skipped axe run with its own reason", async () => {
  const { launch } = fakeBrowser();
  const outcomes = ["navigated away", null, "analysis timed out"];
  const runAxe = async () => {
    const reason = outcomes.shift();
    return reason ? { skipped: true, reason } : { violations: [] };
  };
  const tester = await open({ worktreePath: tempDir() }, { launch, runAxe });
  for (const name of ["a", "b", "c"]) await tester.capture(name);
  const { captures } = await tester.close();
  assert.deepEqual(captures.map((c) => [c.name, c.axeSkipReason]), [["a", "navigated away"], ["b", null], ["c", "analysis timed out"]]);
});

test("with axe not installed, axe.json and the summary hold the skip reason", async () => {
  const { launch } = fakeBrowser();
  const absent = (page, repoRoot) => defaultRunAxe(page, repoRoot, async () => { throw new Error("absent"); });
  const tester = await open({ worktreePath: tempDir() }, { launch, runAxe: absent });
  const shot = await tester.capture("home");
  const summary = await tester.close();
  assert.match(summary.captures[0].axeSkipReason, /@axe-core\/playwright not resolvable/u);
  assert.equal(JSON.parse(readFileSync(shot.axePath, "utf8")).skipped, true);
});

test("capture shoots the second tab that the caller passes, and the first tab when none is passed", async () => {
  const { seen, launch } = fakeBrowser();
  const tester = await open({ worktreePath: tempDir() }, { launch });
  let tabShots = 0;
  let tabClosed = false;
  const tab = {
    ...tester.page,
    screenshot: async () => { if (tabClosed) throw new Error("tab closed"); tabShots += 1; },
    locator: () => ({ ariaSnapshot: async () => "- tab" }),
    close: async () => { tabClosed = true; },
  };
  const shot = await tester.capture("receipt", tab);
  assert.equal(tabShots, 1);
  assert.equal(seen.shots.length, 0);
  assert.equal(readFileSync(shot.ariaPath, "utf8"), "- tab\n");

  await tab.close();
  const first = await tester.capture("home");
  await tester.close();
  assert.equal(tabShots, 1);
  assert.equal(seen.shots.length, 1);
  assert.equal(readFileSync(first.ariaPath, "utf8"), "- main\n");
});

test("an aria snapshot that hits the 5000 ms limit writes the fallback text and the capture completes", async () => {
  const { launch } = fakeBrowser();
  const tester = await open({ worktreePath: tempDir() }, { launch });
  const passed = [];
  // Rejects only when a timeout is passed, so a missing timeout fails this test.
  tester.page.locator = () => ({
    ariaSnapshot: (options) => {
      passed.push(options);
      return new Promise((_, reject) => {
        if (options?.timeout) reject(new Error(`Timeout ${options.timeout}ms exceeded.`));
      });
    },
  });
  const shot = await tester.capture("no body");
  await tester.close();
  // The first call belongs to the state capture, the last one writes aria.txt.
  assert.deepEqual(passed.at(-1), { timeout: 5000 });
  assert.equal(readFileSync(shot.ariaPath, "utf8"), "aria snapshot unavailable: Timeout 5000ms exceeded.\n");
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
