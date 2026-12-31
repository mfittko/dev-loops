#!/usr/bin/env node
/**
 * Bounded wrapper: capture ONE screen's screenshot from a Playwright navigation
 * descriptor, for the loop-grill visual-resources step.
 *
 * A navigation descriptor names how to reach a screen ("go to /settings, click
 * Edit Profile") as an ordered list of steps. This wrapper authenticates via the
 * project's dev-login recipe (when declared), walks the steps against the
 * running-app URL, and captures the final screen — reusing the ui_review drive
 * harness (authenticate, dismissInterstitials, makeRunStep -> captureNamedUiState)
 * rather than a parallel browser impl. It is a THIN adapter: the grill invokes it
 * so no raw browser code runs inline in the skill.
 *
 * Fail-closed: an unavailable runner (browser launch throws), a failed login, or a
 * step that throws returns { ok: false } with a stated reason, so the grill flags
 * the visual gap `unresolved` rather than fabricating a description of the screen.
 */
import { readFileSync as readDescriptorFile } from "node:fs";
import path from "node:path";
import { rm } from "node:fs/promises";
import type { Browser } from "@playwright/test";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { assertConfigLoaded, loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveUiReviewDriveRecipe } from "@dev-loops/core/config/ui-review-recipes";
import { authenticate, dismissInterstitials, makeRunStep } from "./_ui-review-helpers.mts";
import { launchWebkit, toStopReason } from "./ui-review-capture.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  visual-grill-capture.mjs --repo-root <p> --app-url <url> --output-dir <p> --descriptor <json|@file>
Walk a Playwright navigation descriptor headless (WebKit) and capture the final
screen as loop-grill visual context. Authenticates via the .devloops uiReview.login
recipe when one is declared; walks steps unauthenticated otherwise.
Required:
  --repo-root <p>      Absolute path to the worktree carrying the .devloops recipe.
  --app-url <url>      The running-app base URL.
  --output-dir <p>     Directory for the captured screenshot + state.json artifacts.
  --descriptor <v>     Navigation descriptor as inline JSON, or @<path> to read it
                       from a file. Shape: { "name": string, "steps": [ { "action":
                       "goto"|"click"|"fill"|..., "path"?, "selector"?, "value"? } ] }.
Optional:
  -h, --help           Show this help.
Output (stdout, JSON):
  { "ok": bool, "screenshotPath": string|null, "statePath": string|null, "stopReason": string|null }

A broken settings file exits 1.
${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

// A descriptor is semi-trusted plan/issue-authored input; cap the walk so an
// oversized descriptor can't drive an unbounded browser session.
export const MAX_DESCRIPTOR_STEPS = 50;

// Only DOM-interaction actions that reach a screen are allowed. `upload`
// (setInputFiles) makes the browser READ a local file and send it to the app —
// arbitrary local-file exfiltration on a semi-trusted descriptor — so it is
// rejected along with any unknown/missing action.
export const SAFE_STEP_ACTIONS = new Set(["goto", "click", "fill", "select", "dispatch"]);

// The safety rules for a descriptor's steps: a non-empty array within the cap, and
// only allowlisted actions. Returns a reason on violation or null when safe. This
// is the single source of the rules, enforced BOTH at the parse entry (throws) and
// at the exported capture entry (fail-closed envelope), so a programmatic caller
// that bypasses parseDescriptor still cannot drive an unsafe action or launch on a
// malformed descriptor.
type Step = Parameters<ReturnType<typeof makeRunStep>>[0]["step"];
interface Descriptor {
  name: string;
  steps: Step[];
}
// The one read of a step's fields; the descriptor is unchecked JSON.
const stepFields = (step: unknown) => step as { action?: string; path?: string } | null | undefined;

export function validateDescriptorSteps(steps: unknown) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return "descriptor must carry a non-empty `steps` array";
  }
  if (steps.length > MAX_DESCRIPTOR_STEPS) {
    return `descriptor exceeds the ${MAX_DESCRIPTOR_STEPS}-step cap (${steps.length} steps)`;
  }
  for (const step of steps) {
    const action = stepFields(step)?.action;
    if (!SAFE_STEP_ACTIONS.has(action!)) {
      return `unsupported step action "${String(action)}" (allowed: ${[...SAFE_STEP_ACTIONS].join(", ")})`;
    }
  }
  return null;
}

// Only http/https navigation is allowed. A goto `path` that is absolute overrides
// the app base, so validate the RESOLVED URL, not the raw path: this rejects
// file:/data:/javascript:/about: (which could screenshot local file contents into
// the artifact) and any cross-origin override of the running app.
const ALLOWED_NAV_SCHEMES = new Set(["http:", "https:"]);

export function validateNavigation({ appUrl, steps }: { appUrl: string; steps: unknown[] }) {
  let base;
  try {
    base = new URL(appUrl);
  } catch {
    return { ok: false, reason: `app-url is not a valid URL: ${appUrl}` };
  }
  if (!ALLOWED_NAV_SCHEMES.has(base.protocol)) {
    return { ok: false, reason: `app-url scheme "${base.protocol}" is not allowed (http/https only)` };
  }
  for (const raw of steps) {
    const step = stepFields(raw);
    if (step?.action !== "goto") continue;
    let target;
    try {
      target = new URL(step.path ?? "/", appUrl); // same resolution makeRunStep uses
    } catch {
      return { ok: false, reason: `goto path is not a resolvable URL: ${String(step.path)}` };
    }
    if (!ALLOWED_NAV_SCHEMES.has(target.protocol)) {
      return { ok: false, reason: `goto scheme "${target.protocol}" is not allowed (http/https only): ${target.toString()}` };
    }
    if (target.origin !== base.origin) {
      return { ok: false, reason: `goto target overrides the app base origin (${base.origin} → ${target.origin}): ${target.toString()}` };
    }
  }
  return { ok: true };
}

interface VisualArgs extends OutputOptions {
  repoRoot?: string;
  appUrl?: string;
  outputDir?: string;
  descriptor?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  "repo-root": { type: "string" },
  "app-url": { type: "string" },
  "output-dir": { type: "string" },
  descriptor: { type: "string" },
};

export function parseVisualGrillCliArgs(argv: string[]): VisualArgs {
  const options = parseCommandArgs<VisualArgs>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  if (!options.appUrl) throw parseError("Missing required --app-url");
  if (!options.outputDir) throw parseError("Missing required --output-dir");
  if (!options.descriptor) throw parseError("Missing required --descriptor");
  return options;
}

/**
 * Confine a `@<path>` descriptor reference to a relative, non-traversing path
 * inside `base` (the repo/worktree). The descriptor is semi-trusted, so an
 * absolute path, a `..` segment, or any resolved path that escapes `base` is
 * rejected BEFORE any read — no arbitrary local-file read, no /dev/random DoS.
 * Returns the safe absolute path to read.
 */
export function resolveDescriptorPath(rawPath: string, base?: string) {
  if (!base) throw new Error("descriptor @<path> requires a repo-root base to confine the read");
  if (path.isAbsolute(rawPath)) throw new Error(`descriptor @<path> must be relative to the repo root, not absolute: ${rawPath}`);
  if (rawPath.split(/[/\\]/u).includes("..")) throw new Error(`descriptor @<path> must not contain a ".." segment: ${rawPath}`);
  const baseAbs = path.resolve(base);
  const resolved = path.resolve(baseAbs, rawPath);
  if (resolved !== baseAbs && !resolved.startsWith(baseAbs + path.sep)) {
    throw new Error(`descriptor @<path> escapes the repo root: ${rawPath}`);
  }
  return resolved;
}

/**
 * Parse the navigation descriptor from an inline JSON string or an `@<path>`
 * reference. Fail closed: malformed JSON, a missing `name`, or an empty `steps`
 * array throws — a descriptor that cannot be walked must never silently capture
 * a wrong (or blank) screen. An `@<path>` reference is confined to `base` (the
 * repo root); the inline `{...}` form is unaffected.
 */
export function parseDescriptor(raw: string, { readFileSync, base }: { readFileSync?: (file: string, encoding: "utf8") => string; base?: string } = {}): Descriptor {
  let text = raw;
  if (typeof raw === "string" && raw.startsWith("@")) {
    if (!readFileSync) throw new Error("descriptor @<path> requires a file reader");
    text = readFileSync(resolveDescriptorPath(raw.slice(1), base), "utf8");
  }
  let descriptor;
  try {
    descriptor = JSON.parse(text);
  } catch (err) {
    throw new Error(`descriptor is not valid JSON: ${((err as Error | undefined)?.message ?? String(err)).split("\n")[0]}`);
  }
  if (!descriptor || typeof descriptor.name !== "string" || descriptor.name.trim().length === 0) {
    throw new Error("descriptor must carry a non-empty string `name`");
  }
  const stepsReason = validateDescriptorSteps(descriptor.steps);
  if (stepsReason) {
    throw new Error(stepsReason);
  }
  return descriptor;
}

/**
 * Authenticate (when a recipe is declared), walk the descriptor's steps, and
 * return the final captured screen. The browser launch/config load are injectable
 * seams so the wiring is exercised without a real browser. Any thrown error (login
 * failure, unreachable step, screenshot write) degrades to { ok: false } with a
 * stated reason — the grill's fail-closed contract.
 */
// Remove a step's on-disk capture bundle (the whole named-state dir the screenshot
// lives in). Fail-safe: a missing dir is fine — the goal is only that no off-origin
// bundle persists.
type Capture = Awaited<ReturnType<ReturnType<typeof makeRunStep>>>;

async function removeCaptureArtifact(capture: Capture | null) {
  const anchor = capture?.screenshotPath ?? capture?.statePath;
  if (!anchor) return;
  // Best-effort cleanup: a teardown error (EACCES/EPERM) must not escape and turn a
  // fail-closed path into a rejection — the caller is always owed a structured result.
  try {
    await rm(path.dirname(anchor), { recursive: true, force: true });
  } catch {
    // ponytail: swallow — leaving a bundle is less bad than breaking the fail-closed contract.
  }
}

// Remove EVERY capture bundle written this invocation (the whole named-states
// subtree under outputDir). The fail-closed paths use this rather than pruning
// only the last returned bundle: if captureNamedUiState throws mid-write (after
// screenshot.png but before returning), the partial bundle isn't tracked by
// `last`, and a runtime off-origin navigation could have produced it — so on any
// failure we clear the whole subtree to honor "no off-origin artifact persists".
async function removeAllCaptures(outputDir?: string) {
  if (!outputDir) return;
  try {
    await rm(path.join(outputDir, "named-states"), { recursive: true, force: true });
  } catch {
    // ponytail: swallow — best-effort, must not break the fail-closed envelope.
  }
}

export async function captureDescriptorScreen(
  { repoRoot, appUrl, outputDir, descriptor }: { repoRoot: string; appUrl: string; outputDir: string; descriptor: Descriptor },
  { loadConfig = loadDevLoopConfig, launchBrowser = launchWebkit }: { loadConfig?: typeof loadDevLoopConfig; launchBrowser?: typeof launchWebkit } = {},
) {
  let browser: Browser | undefined;
  // The most recent capture bundle written to disk; hoisted so the failure catch
  // can prune a half-walked intermediate too.
  let last: Capture | null = null;
  try {
    // Self-validate the steps even though runCli parses first: this entry is
    // exported, so a programmatic caller could bypass parseDescriptor. Reject an
    // unsafe/malformed descriptor (non-array steps, over cap, `upload`/unknown
    // action) BEFORE launching a browser.
    const stepsReason = validateDescriptorSteps(descriptor?.steps);
    if (stepsReason) {
      return { ok: false, screenshotPath: null, statePath: null, stopReason: stepsReason };
    }
    // Validate navigation BEFORE launching a browser, so a file:// / cross-origin
    // goto is rejected without ever opening a page.
    const nav = validateNavigation({ appUrl, steps: descriptor.steps });
    if (!nav.ok) {
      return { ok: false, screenshotPath: null, statePath: null, stopReason: nav.reason };
    }
    const { config } = assertConfigLoaded(await loadConfig({ repoRoot }));
    const recipe = resolveUiReviewDriveRecipe(config);
    // Without a userDataDir the launcher returns a Browser.
    browser = await launchBrowser({ repoRoot }) as Browser;
    const context = await browser.newContext();
    const page = await context.newPage();
    if (recipe) {
      const auth = await authenticate({ page, login: recipe.login, interstitials: recipe.interstitials });
      if (!auth.ok) {
        return { ok: false, screenshotPath: null, statePath: null, stopReason: `authentication failed: ${auth.detail}` };
      }
      await dismissInterstitials({ page, interstitials: recipe.interstitials });
    }
    const appOrigin = new URL(appUrl).origin;
    // Start the walk ON the app origin: authentication may have left the page on a
    // separate login origin, and a non-`goto` first step would otherwise run against
    // whatever page is currently open. Navigate to appUrl (validated http/https) and
    // verify the origin before the first step, so every step — goto or not — runs on
    // the app. A redirect that lands off-origin fails closed.
    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    if (new URL(page.url()).origin !== appOrigin) {
      await removeAllCaptures(outputDir);
      return { ok: false, screenshotPath: null, statePath: null, stopReason: `could not reach the app origin (landed on ${page.url()})` };
    }
    const runStep = makeRunStep({ page, outputDir });
    const flow = { name: descriptor.name };
    for (let index = 0; index < descriptor.steps.length; index += 1) {
      const prior = last;
      last = await runStep({ appUrl, flow, step: descriptor.steps[index], index });
      // Only the FINAL screen is loop-grill context; delete the superseded prior
      // bundle so a sensitive intermediate state (e.g. a screen after a credential
      // `fill`) never lingers on disk.
      await removeCaptureArtifact(prior);
      // Runtime confinement: a server-side redirect or a click-navigation can leave
      // the app origin after the pre-launch check. If it did, fail closed — never
      // return a screenshot of an off-origin page. Delete this step's bundle first.
      const currentUrl = page.url();
      if (new URL(currentUrl).origin !== appOrigin) {
        // Clear the whole capture subtree, not just `last` — a mid-write partial
        // bundle of this off-origin page may exist untracked.
        await removeAllCaptures(outputDir);
        last = null;
        return { ok: false, screenshotPath: null, statePath: null, stopReason: `navigation left the app origin: ${currentUrl}` };
      }
    }
    return { ok: true, screenshotPath: last!.screenshotPath, statePath: last!.statePath, stopReason: null }; // `!`: the steps are non-empty
  } catch (err) {
    // Runner unavailable (launch threw) or a step failed => fail closed with a
    // reason, so the grill flags the visual gap unresolved. Clear the whole capture
    // subtree — a step that threw mid-write (after screenshot.png, before returning)
    // leaves a partial bundle `last` doesn't reference.
    await removeAllCaptures(outputDir);
    return { ok: false, screenshotPath: null, statePath: null, stopReason: toStopReason(err) };
  } finally {
    // Best-effort teardown: a close() error must not mask the returned envelope.
    try {
      await browser?.close();
    } catch {
      // ponytail: swallow — the structured result already went out; a dangling browser
      // is a lesser evil than rejecting a fail-closed path.
    }
  }
}

// The parser requires all four flags.
async function operate({ repoRoot, appUrl, outputDir, descriptor: raw }: Required<VisualArgs>) {
  let descriptor;
  try {
    descriptor = parseDescriptor(raw, { readFileSync: readDescriptorFile, base: repoRoot });
  } catch (err) {
    // Truncate consistently with the other fail-closed envelopes so a pathological
    // parse error can't bloat stdout/stderr or make jq parsing brittle.
    return { ok: false, screenshotPath: null, statePath: null, stopReason: toStopReason(err) };
  }
  return captureDescriptorScreen({ repoRoot, appUrl, outputDir, descriptor });
}

const SHELL: CommandShell<VisualArgs, Awaited<ReturnType<typeof operate>>> = {
  usage: `${USAGE}\n`,
  parse: parseVisualGrillCliArgs,
  operate: (options) => operate(options as Required<VisualArgs>),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
