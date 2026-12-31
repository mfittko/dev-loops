/**
 * Browser driver library of the usability study: one persistent WebKit profile
 * per provisioned tester, a storage preflight, viewport captures with axe and
 * the small helpers every tester needs.
 */
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveUiReviewDriveRecipe } from "@dev-loops/core/config/ui-review-recipes";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { captureNamedUiState, defaultRunAxe, launchWebkit, normalizeViewportSegment } from "./ui-review-capture.mts";
import { authenticate } from "./_ui-review-helpers.mts";
import type { BrowserContext, FileChooser, Page } from "@playwright/test";

type Json = any; // parsed JSON: the provision result of usability-provision
type Viewport = { width: number; height: number };

const PREFLIGHT_PATH = "/__dev-loops-storage-preflight";
const PREFLIGHT_BYTES = 5 * 1024 * 1024;
const PREFLIGHT_TIMEOUT_MS = 10_000;

export function profileDirFor(provisionResult: Json) {
  return path.join(provisionResult.worktreePath, "tmp", "usability-profile");
}

function stop(message: string, recovery: string) {
  return Object.assign(new Error(`${message}. Recovery: ${recovery}`), { recovery });
}

function requireAppOrigin(url: string, readyUrl: string, label: string, recovery: string) {
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    // reported as a mismatch below
  }
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.origin !== new URL(readyUrl).origin) {
    throw stop(`${label} ${JSON.stringify(url)} is not on the provisioned app`, recovery);
  }
}

/** The tester's profile directory, created inside its worktree. */
function createProfileDir(provisionResult: Json) {
  const { worktreePath } = provisionResult;
  if (!statSync(worktreePath, { throwIfNoEntry: false })?.isDirectory()) {
    throw stop(`the provisioned worktree ${worktreePath} does not exist`, "run usability-provision again");
  }
  const profileDir = profileDirFor(provisionResult);
  // Checked before mkdir, so a symlinked tmp creates nothing outside the worktree.
  if (!realpathNearestExisting(profileDir).startsWith(`${realpathNearestExisting(worktreePath)}/`)) {
    throw stop(`the profile directory ${profileDir} resolves outside the worktree`, "remove the tmp symlink from the target branch, then provision again");
  }
  mkdirSync(profileDir, { recursive: true });
  return profileDir;
}

// Runs in its own page on a routed blank document of the app origin. A service
// worker that the app registered earlier in this profile can still answer it.
async function preflightStorage(context: BrowserContext, origin: string) {
  const url = `${origin}${PREFLIGHT_PATH}`;
  const page = await context.newPage();
  await page.route(url, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(url);
  const result = await page.evaluate(async ({ bytes, timeoutMs }) => {
    type Preflight = { error?: { name?: string; message: string }; quota?: number | null; usage?: number | null };
    const done = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const work = async (): Promise<Preflight> => {
      const name = "dev-loops-storage-preflight";
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore("blobs");
      const db = await done(open);
      await new Promise((resolve, reject) => {
        const tx = db.transaction("blobs", "readwrite");
        tx.objectStore("blobs").put(new Blob([new Uint8Array(bytes)]), "probe");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      const read = await done(db.transaction("blobs").objectStore("blobs").get("probe"));
      db.close();
      indexedDB.deleteDatabase(name);
      if (read?.size !== bytes) return { error: { name: "ReadMismatch", message: "the Blob read back differs" } };
      const estimate = await navigator.storage?.estimate?.();
      return { quota: estimate?.quota ?? null, usage: estimate?.usage ?? null };
    };
    const timeout = new Promise<Preflight>((resolve) => setTimeout(() => resolve({ error: { name: "TimeoutError", message: `no answer within ${timeoutMs} ms` } }), timeoutMs));
    return Promise.race([work().catch((e) => ({ error: { name: e?.name, message: String(e?.message ?? e) } })), timeout]);
  }, { bytes: PREFLIGHT_BYTES, timeoutMs: PREFLIGHT_TIMEOUT_MS });
  await page.close();
  if (result.error) {
    const full = result.error.name === "QuotaExceededError";
    const what = full
      ? "the browser storage quota cannot hold a 5 MiB Blob"
      : "the browser refused the IndexedDB Blob write";
    const recovery = full
      ? "free disk space, then run the tester again"
      : "remove this tester with `loop ui-review-teardown --repo-root <checkout> --provision-result <this run's --out file> --confirm`, run usability-provision again and pass the new result to the driver";
    throw stop(`storage preflight failed: ${what} (${result.error.name}: ${result.error.message})`, recovery);
  }
  return result;
}

// Replaces getUserMedia with a blank canvas track and a silent audio track.
function stubGetUserMedia() {
  if (!globalThis.MediaDevices) return;
  // On the prototype: WebKit can drop a property set on the mediaDevices wrapper.
  MediaDevices.prototype.getUserMedia = async (constraints) => {
    const tracks = [];
    if (constraints?.video) {
      const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 480 });
      // cast: a canvas that was just created has no other context type, so "2d" is available.
      canvas.getContext("2d")!.fillRect(0, 0, 640, 480);
      tracks.push(...canvas.captureStream().getTracks());
    }
    if (constraints?.audio) tracks.push(...new AudioContext().createMediaStreamDestination().stream.getTracks());
    return new MediaStream(tracks);
  };
}

// Highest numbered capture already on disk, so a reopened tester never overwrites.
function lastCaptureNumber(outputDir: string) {
  let entries;
  try {
    entries = readdirSync(path.join(outputDir, "named-states"));
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
    return 0;
  }
  return Math.max(0, ...entries.map((e) => Number.parseInt(e, 10) || 0));
}

export async function openUsabilityTester(
  { provisionResult, startUrl, viewport, outputDir, stubMedia = false }: { provisionResult: Json; startUrl: string; viewport?: Viewport; outputDir: string; stubMedia?: boolean },
  { launch = launchWebkit, runAxe = defaultRunAxe }: { launch?: typeof launchWebkit; runAxe?: typeof defaultRunAxe } = {},
) {
  if (provisionResult?.ok !== true || provisionResult.boot?.ready !== true || typeof provisionResult.worktreePath !== "string") {
    throw stop("the provision result has no ready app", "run usability-provision again and pass its result");
  }
  const { worktreePath } = provisionResult;
  const { readyUrl } = provisionResult.boot;
  requireAppOrigin(startUrl, readyUrl, "start URL", `start the drive at the provisioned URL ${readyUrl}`);
  normalizeViewportSegment(viewport);
  if (!outputDir) throw new Error("outputDir is required");

  // Loaded before the profile directory and the browser, so a broken file refuses with nothing written.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: worktreePath });
  let number = lastCaptureNumber(outputDir);
  const userDataDir = createProfileDir(provisionResult);
  // cast: with a userDataDir, launchWebkit returns a persistent context.
  const context = await launch({ repoRoot: worktreePath, userDataDir, contextOptions: viewport ? { viewport } : {} }) as BrowserContext;
  let page: Page;
  let storage;
  try {
    page = context.pages()[0] ?? await context.newPage();
    storage = await preflightStorage(context, new URL(readyUrl).origin);
    if (stubMedia) await context.addInitScript(stubGetUserMedia);
    await page.goto(startUrl);
  } catch (err) {
    await context.close();
    throw err;
  }

  const captures: object[] = [];
  // `target` is a second tab of the same context (the "new tab" action).
  async function capture(name: string, target = page) {
    number += 1;
    const paths = await captureNamedUiState({
      page: target,
      sliceId: "usability",
      stateName: `${String(number).padStart(2, "0")} ${name}`,
      viewport: target.viewportSize() ?? undefined,
      fullPage: false, // visibility claims rest on what the viewport shows
      outputDir,
      repoRoot: worktreePath,
      runAxe,
    });
    const ariaPath = path.join(paths.artifactDir, "aria.txt");
    let aria;
    try {
      // Same limit as captureNamedUiState; Playwright's default is 30 s.
      aria = await target.locator("body").ariaSnapshot({ timeout: 5000 });
    } catch (err: any) {
      aria = `aria snapshot unavailable: ${err.message}`;
    }
    await writeFile(ariaPath, `${aria}\n`, "utf8");
    const entry = { name, artifactDir: paths.artifactDir, screenshotPath: paths.screenshotPath, statePath: paths.statePath, axePath: paths.axePath, ariaPath, axeSkipReason: paths.axeSkipReason ?? null };
    captures.push(entry);
    return entry;
  }

  return {
    page,
    capture,
    async login() {
      const recipe = resolveUiReviewDriveRecipe(config);
      if (!recipe) throw stop("no uiReview.login recipe in the target", "declare uiReview.login in the .devloops of the target");
      requireAppOrigin(recipe.login.loginUrl, readyUrl, "login URL", `set uiReview.login.loginUrl in the .devloops of the target to a URL on ${new URL(readyUrl).origin}, commit and push it, then provision again`);
      return authenticate({ page, login: recipe.login, interstitials: recipe.interstitials });
    },
    async pickFiles(selector: string, files: Parameters<FileChooser["setFiles"]>[0]) {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click(selector)]);
      await chooser.setFiles(files);
    },
    // Browser zoom at 200% lays the page out in half the CSS pixels.
    async captureZoom200(name: string) {
      const size = page.viewportSize();
      if (!size) throw new Error("captureZoom200 needs a fixed viewport");
      await page.setViewportSize({ width: Math.round(size.width / 2), height: Math.round(size.height / 2) });
      try {
        return await capture(`${name} zoom 200`);
      } finally {
        await page.setViewportSize(size);
      }
    },
    async captureRootFont200(name: string) {
      // CSSOM writes pass a strict CSP; an injected style element would not.
      const previous = await page.evaluate(() => {
        const root = document.documentElement;
        const before = root.style.fontSize;
        root.style.setProperty("font-size", `${Number.parseFloat(getComputedStyle(root).fontSize) * 2}px`, "important");
        return before;
      });
      try {
        return await capture(`${name} root font 200`);
      } finally {
        await page.evaluate((before: string) => { document.documentElement.style.fontSize = before; }, previous);
      }
    },
    async close() {
      await context.close();
      return { captures, storage, stubs: stubMedia ? ["getUserMedia"] : [] };
    },
  };
}
