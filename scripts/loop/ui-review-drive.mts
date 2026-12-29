#!/usr/bin/env node
/**
 * CLI/harness wrapper for the ui_review drive orchestrator (Stage 2).
 *
 * Launches one headless WebKit context, authenticates as the change's target
 * role via the project's dev-login recipe, dismisses config-declared
 * interstitials once, then walks the changed flows against the arbitrary
 * running-app URL from Stage 1 — capturing a step screenshot + state.json + snapshot.json + axe.json + console.json per
 * step. Response/requestfailed/pageerror listeners plus a server-log tail run
 * throughout so a swallowed error response is still recorded. The per-step
 * capture SLICES the listener buffer (the events since the previous step) into
 * that step's console.json for per-state attribution, WITHOUT clearing the
 * buffer — so the same classified events still reach the drive's walk-level
 * failure gate. The mechanical `ok`/`failures` gate stays authoritative: a
 * captured step-scoped error deterministically fails the drive closed, and keeps
 * its source-line anchoring, independent of the review mode or the LLM.
 *
 * This is a thin adapter: it wires the real IO seams (WebKit browser/page, the
 * page-event listeners, captureNamedUiState, the login form driving, the
 * server-log tail) into the pure core orchestrator
 * (packages/core/src/loop/ui-review-drive.mts). The decision logic (flow
 * selection, cap enforcement, failure classification) lives in core.
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { loadDevLoopConfig, resolveUiReviewDriveRecipe } from "@dev-loops/core/config";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { readLightTrack as readLightTrackGrant } from "../github/_gate-light-track-grant.mts";
import { driveUiReview, driveUiReviewLight, MUST_FIX, isAbortedRequestFailure, isErrorResponseStatus, PAGE_ERROR_STACK_MAX_CHARS, DRIVE_SESSION_HEADER } from "@dev-loops/core/loop/ui-review-drive";
import { buildNamedUiStateArtifactPaths, captureNamedUiState, launchWebkit, toStopReason } from "./ui-review-capture.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import type { Browser, Page } from "@playwright/test";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  ui-review-drive.mjs --repo-root <p> --app-url <url> --output-dir <p> [--changed-path <p> ...] [--out <p>]
  ui-review-drive.mjs --repo-root <p> --app-url <url> --output-dir <p> --profile light --pr <n> [--repo <slug>] [--out <p>]
Authenticate as the target role and drive the changed UI flows headless (WebKit),
capturing step screenshots + error-response/pageerror/server-log failures (Stage 2 of the ui_review route).
Required:
  --repo-root <p>      Absolute path to the (provisioned) worktree carrying the .devloops recipe.
  --app-url <url>      The running-app URL handed off by Stage 1.
  --output-dir <p>     Directory for the ordered step screenshots + state.json + snapshot.json + axe.json + console.json artifacts.
Optional:
  --changed-path <p>   A changed file path (repeatable); drives the changed-flow selection heuristic.
  --out <p>            Also write the result JSON to <p> (pass it to the next stage; no shell redirect).
  --profile light      Drive the uiReview.light matrix (states x viewports x locales) instead of the flows. Requires --pr and a
                       verified light-track grant for that PR; ignores uiReview.flows and --changed-path. The result adds
                       "coverage": { expected, captured, missing } (cells { state, viewport, locale }).
  --pr <n>             PR number whose light-track grant gates --profile light.
  --repo <slug>        Repository slug for the grant check (auto-detected from the git remote of --repo-root when omitted).
  -h, --help           Show this help.
Output (stdout, JSON):
  { "ok": bool, "stopped": bool, "stopReason": string|null,
    "steps": [...], "captures": [...], "failures": [...], "caps": {...},
    "appUrl": string|null, "driveSession": string|null, "rowManifest": [...], "logs": [...] }
  driveSession is advertised to the app on the ${DRIVE_SESSION_HEADER} header and stamps
  each rowManifest record (a mutating step), so Stage-5 teardown can drop exactly those rows.
  On the walk (non-stopped) path the envelope also carries "screensSkipped": number
  (steps dropped past the maxScreenshots cap).
  With --profile light, the grant stop and the missing uiReview.light stop also carry
  "recovery": string (the grant reader's recovery on the grant stop, "operator" on the missing
  recipe stop).

${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

/** `repoRoot`, `appUrl` and `outputDir` are set unless `help` is. */
interface Args extends OutputOptions {
  repoRoot: string;
  appUrl: string;
  outputDir: string;
  changedPaths: string[];
  profile?: string;
  pr?: number;
  repo?: string;
  out?: string;
}

type DriveSeams = NonNullable<Parameters<typeof driveUiReview>[1]>;
type LightSeams = NonNullable<Parameters<typeof driveUiReviewLight>[1]>;
type RunStepInput = Parameters<DriveSeams["runStep"]>[0];
type Step = RunStepInput["step"] & { selector: string; value?: string; event?: string; interactionState?: string };

interface CapturedEvents {
  responses: { url?: string; status: number }[];
  requestFailures: { url?: string; failure: string | null }[];
  pageErrors: { message: string; stack: string | null }[];
}

/** What a listener reads of a response, a request or a page error; a test fake may hold plain values. */
interface PageEvent {
  status?: number | (() => number);
  url?: string | (() => string);
  failure?: string | (() => { errorText?: string } | null);
  message?: string;
  stack?: string | null;
}

interface PageEvents {
  on(event: string, listener: (value: PageEvent) => void): unknown;
}

interface LoginRecipe {
  loginUrl: string;
  usernameSelector?: string | null;
  usernameValue?: string | null;
  passwordSelector?: string | null;
  passwordValue?: string | null;
  submitSelector: string;
  successSelector: string;
}

type LightTrackReader = (args: { repo: string; pr?: number; boundary: string }) => Promise<{ granted: boolean; recovery?: string | null }>;

interface Seams {
  importPlaywright?: () => unknown;
  launchBrowser?: (options: { repoRoot: string }) => Promise<Browser>;
  readLightTrack?: LightTrackReader;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  "repo-root": { type: "string" },
  "app-url": { type: "string" },
  "output-dir": { type: "string" },
  "changed-path": { type: "string", multiple: true },
  out: { type: "string" },
  profile: { type: "string" },
  pr: { type: "string" },
  repo: { type: "string" },
};

export function parseUiReviewDriveCliArgs(argv: string[]): Args {
  const { changedPath = [], ...parsed } = parseCommandArgs<Args & { changedPath?: string[] }>(argv, OPTIONS, parseError, { positionalLabel: null });
  const options: Args = { ...parsed, changedPaths: changedPath };
  if (options.help) return options;
  if (options.pr !== undefined) options.pr = parsePositiveInteger(String(options.pr), "--pr", parseError);
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  if (!options.appUrl) throw parseError("Missing required --app-url");
  if (!options.outputDir) throw parseError("Missing required --output-dir");
  if (options.profile !== undefined && options.profile !== "light") throw parseError(`Unknown --profile "${options.profile}"; the accepted form is --profile light --pr <n> [--repo <slug>]`);
  if (options.profile === "light" && options.pr === undefined) throw parseError("--profile light requires --pr <n> (accepted form: --profile light --pr <n> [--repo <slug>])");
  if (options.profile === undefined && (options.pr !== undefined || options.repo !== undefined)) throw parseError("--pr and --repo apply to --profile light only (accepted form: --profile light --pr <n> [--repo <slug>])");
  return options;
}

/**
 * Register the response/requestfailed/pageerror listeners on a page (or any
 * object exposing the same `on(event, cb)` emitter interface, so this is unit
 * testable without a browser). Only error responses (per isErrorResponseStatus,
 * the shared threshold owner) are retained so the buffer stays bounded; the pure
 * classifier decides severity from the collected set.
 *
 * `sliceCapturedEvents()` returns the events appended since the previous slice
 * and advances an internal cursor — it does NOT clear the buffer. The per-step
 * capture slices its window into that state's console.json (per-state
 * attribution), while `getCapturedEvents()` returns the whole buffer to
 * `driveUiReview` at walk end. A step-scoped error lands in its state's
 * console.json AND still drives the drive's `ok`/`failures` gate (keeping its
 * source-line anchoring). Exception: login-window events reach no console.json,
 * and `driveUiReview` logs a login-window 401 instead of classifying it.
 *
 * @returns {{ getCapturedEvents: () => {responses:object[],requestFailures:object[],pageErrors:object[]}, sliceCapturedEvents: () => {responses:object[],requestFailures:object[],pageErrors:object[]} }}
 */
export function attachPageListeners(page: PageEvents) {
  const responses: CapturedEvents["responses"] = [];
  const requestFailures: CapturedEvents["requestFailures"] = [];
  const pageErrors: CapturedEvents["pageErrors"] = [];
  page.on("response", (res) => {
    const status = typeof res.status === "function" ? res.status() : res.status;
    if (isErrorResponseStatus(status)) {
      const url = typeof res.url === "function" ? res.url() : res.url;
      responses.push({ url, status: status as number });
    }
  });
  page.on("requestfailed", (req) => {
    const url = typeof req.url === "function" ? req.url() : req.url;
    const failure = typeof req.failure === "function" ? req.failure()?.errorText : req.failure;
    // Pre-filter browser-aborted requests here, mirroring the response listener's
    // isErrorResponseStatus pre-filter above: bounds the buffer AND keeps
    // navigation-cancelled assets out of each state's console.json, which shapes
    // this same buffer. The classifier owns the policy (isAbortedRequestFailure).
    if (isAbortedRequestFailure(failure)) return;
    requestFailures.push({ url, failure: failure ?? null });
  });
  page.on("pageerror", (err) => {
    // Carry err.stack (the file:line signal Stage 3's exception -> source-line
    // mapping needs); the classifier bounds it before it lands on the feed.
    pageErrors.push({ message: err?.message ?? String(err), stack: err?.stack ?? null });
  });
  // Per-state attribution cursor: return the window appended since the previous
  // slice and advance. Slicing does not clear the buffer, so getCapturedEvents()
  // still returns every event.
  const cursor = { responses: 0, requestFailures: 0, pageErrors: 0 };
  const sliceCapturedEvents = () => {
    const slice = {
      responses: responses.slice(cursor.responses),
      requestFailures: requestFailures.slice(cursor.requestFailures),
      pageErrors: pageErrors.slice(cursor.pageErrors),
    };
    cursor.responses = responses.length;
    cursor.requestFailures = requestFailures.length;
    cursor.pageErrors = pageErrors.length;
    return slice;
  };
  return { getCapturedEvents: () => ({ responses, requestFailures, pageErrors }), sliceCapturedEvents };
}

/** Shape a per-state slice of listener events into the console.json
 * review-input payload: JS `pageerror`s become `consoleErrors`, error responses
 * and failed requests become `failedRequests`. Returns null when the slice is
 * empty, so an errorless state emits a deterministic JSON null (mirroring the
 * axe best-effort policy) rather than an empty envelope. */
export function toPerStateConsolePayload(events: Partial<CapturedEvents> = {}) {
  const consoleErrors = (events.pageErrors ?? []).map((e) => ({
    message: e.message ?? null,
    // Clamp to the SAME bound the mechanical feed uses (classifyFailures) so a
    // runaway stack can't bloat console.json and the two views stay consistent.
    stack: typeof e.stack === "string" && e.stack.length > 0 ? e.stack.slice(0, PAGE_ERROR_STACK_MAX_CHARS) : null,
  }));
  const failedRequests = [
    ...(events.responses ?? []).map((r) => ({ kind: "error-response", url: r.url ?? null, status: r.status })),
    ...(events.requestFailures ?? []).map((f) => ({ kind: "request-failed", url: f.url ?? null, failure: f.failure ?? null })),
  ];
  if (consoleErrors.length === 0 && failedRequests.length === 0) return null;
  return { consoleErrors, failedRequests };
}

/** Cap the bytes a single tail read pulls into memory, so a huge log growth
 * (a runaway error loop dumping megabytes) can't OOM the drive. On overflow we
 * keep the LAST maxBytes of the delta (the newest lines, where a just-logged 500
 * lives) and log the truncation — a bounded cap, never a silent one. */
const SERVER_LOG_TAIL_MAX_BYTES = 1024 * 1024; // 1 MiB

/**
 * Open a server-log tail bound to the log's size at drive start. `read()` returns
 * only the bytes appended since — the tail of one drive run, so a 500 logged
 * during the walk is captured without dragging in unrelated history.
 *
 * ponytail: tracks a byte offset, not the inode. If the project rotates the log
 * mid-run the offset goes stale; upgrade to an inode/rename watch if that
 * matters. Absent log path => a no-op read (empty tail).
 *
 * @param {string|null} logPath
 * @param {{maxBytes?:number, log?:(msg:string)=>void}} [opts] - `maxBytes` caps a
 *   single read; `log` receives a truncation note when the delta exceeds it.
 *   Defaults to `console.warn` so a truncation is surfaced by default (honoring
 *   the "logged, never silent" contract); pass `log: () => {}` to opt into silence.
 */
export function openServerLogTail(logPath: string | null, { maxBytes = SERVER_LOG_TAIL_MAX_BYTES, log = console.warn }: { maxBytes?: number; log?: (msg: string) => void } = {}) {
  if (!logPath) return { read: async () => "" };
  let startOffset = 0;
  try {
    startOffset = statSync(logPath).size;
  } catch {
    startOffset = 0; // not created yet; read from the beginning once it exists
  }
  return {
    read: async () => {
      let handle;
      try {
        handle = await open(logPath, "r");
        const { size } = await handle.stat();
        if (size <= startOffset) return "";
        const delta = size - startOffset;
        // Keep the newest maxBytes of the delta on overflow; read from the tail.
        const length = Math.min(delta, maxBytes);
        const readFrom = size - length;
        if (delta > maxBytes) {
          log(`server-log tail truncated: kept the last ${length} of ${delta} appended byte(s) at the ${maxBytes}-byte cap`);
        }
        const buf = Buffer.alloc(length);
        await handle.read(buf, 0, length, readFrom);
        return buf.toString("utf8");
      } catch (err) {
        // Degrade to an empty tail, but never silently: a present-but-unreadable
        // log (permissions, mid-run rotation) is a real signal, not "no errors".
        log(`server-log tail unreadable at ${logPath}; treated as empty: ${((err as Error | undefined)?.message ?? String(err)).split("\n")[0]}`);
        return "";
      } finally {
        await handle?.close();
      }
    },
  };
}

/** Drive the dev-login recipe in the browser and confirm the session by waiting
 * for `successSelector`. Fail closed: any timeout/throw => {ok:false} with a
 * stated reason, so the core STOPS rather than driving an unauthenticated app. */
export async function authenticate({ page, login, interstitials = [], timeoutMs = 15000 }: { page: Page; login: LoginRecipe; interstitials?: object[]; timeoutMs?: number }) {
  try {
    await page.goto(login.loginUrl, { waitUntil: "domcontentloaded" });
    // A config-declared interstitial (cookie consent) can overlay the login
    // form and swallow the submit click — dismiss on the login page too, not
    // only after auth (dismissal stays best-effort and idempotent).
    await dismissInterstitials({ page, interstitials });
    if (login.usernameSelector && login.usernameValue != null) {
      await page.fill(login.usernameSelector, login.usernameValue);
    }
    if (login.passwordSelector && login.passwordValue != null) {
      await page.fill(login.passwordSelector, login.passwordValue);
    }
    await page.click(login.submitSelector);
    await page.waitForSelector(login.successSelector, { timeout: timeoutMs, state: "visible" });
    return { ok: true, detail: `session confirmed via ${login.successSelector}` };
  } catch (err) {
    return { ok: false, detail: ((err as Error | undefined)?.message ?? String(err)).split("\n")[0].slice(0, 300) };
  }
}

/** Dismiss config-declared interstitials once, best-effort: an interstitial that
 * never appears or is not clickable is skipped silently so one stubborn overlay
 * can't abort the walk. */
export async function dismissInterstitials({ page, interstitials, timeoutMs = 2000 }: { page: Page; interstitials?: object[] | null; timeoutMs?: number }) {
  const dismissed: string[] = [];
  for (const it of (interstitials ?? []) as { selector: string }[]) {
    try {
      const el = page.locator(it.selector).first();
      await el.waitFor({ timeout: timeoutMs, state: "visible" });
      await el.click();
      dismissed.push(it.selector);
    } catch {
      // Not shown this run (or not clickable) — dismissal is best-effort.
    }
  }
  return { dismissed };
}

/** Map one declared step to its Playwright page call, then capture the state.
 * Exported so the per-state attribution + consolePath threading has a regression
 * test against the REAL production wiring (not a substitute fake runStep). */
export function makeRunStep({ page, outputDir, sliceCapturedEvents, repoRoot, log = () => {} }: {
  page: Page;
  outputDir: string;
  sliceCapturedEvents?: () => CapturedEvents;
  repoRoot?: string;
  log?: (msg: string) => void;
}) {
  let axeSkipLogged = false;
  // The Playwright page keeps its size across steps, so a declared viewport stays
  // in effect for later undeclared steps too. Carry it forward so the slug always
  // names the viewport the page is ACTUALLY at — never a stale `default`. Before
  // any explicit resize the page is at the context default, which slugs as `default`.
  let effectiveViewport: Step["viewport"];
  // Directories this run has written: a second step of one name must not overwrite the first.
  const usedStatePaths = new Set<string>();
  return async (input: RunStepInput) => {
    const { appUrl, flow, index } = input;
    const step = input.step as Step;
    const sel = step.selector;
    // Apply a declared viewport BEFORE the action so the render (and its capture)
    // reflects it — otherwise a mobile-slugged directory would hold desktop pixels.
    if (step.viewport) {
      await page.setViewportSize(step.viewport);
      effectiveViewport = step.viewport;
    }
    switch (step.action) {
      case "goto":
        await page.goto(new URL(step.path ?? "/", appUrl!).toString(),{ waitUntil: "domcontentloaded" });
        break;
      case "click":
        await page.click(sel);
        break;
      case "fill":
        await page.fill(sel, step.value ?? "");
        break;
      case "select":
        await page.selectOption(sel, step.value ?? "");
        break;
      case "upload":
        await page.setInputFiles(sel, step.value ?? "");
        break;
      case "dispatch":
        await page.dispatchEvent(sel, step.event ?? "click");
        break;
      default:
        throw new Error(`unknown step action: ${step.action}`);
    }
    let stateName = step.name ?? `${flow.name} ${step.action} ${index + 1}`;
    // Slice the walk-level listener window for THIS state IMMEDIATELY after the step
    // action — BEFORE capturing artifacts — so the attribution cursor advances even if
    // captureNamedUiState later throws (screenshot/file-write failure). Otherwise the
    // next step's console.json would misattribute this step's events. Slicing never
    // clears the buffer, so getCapturedEvents still feeds the whole set to the
    // mechanical fail-closed gate.
    const consolePayload = sliceCapturedEvents ? toPerStateConsolePayload(sliceCapturedEvents()) : undefined;
    const statePathFor = (name: string) =>buildNamedUiStateArtifactPaths({ outputDir, sliceId: flow.name, stateName: name, viewport: effectiveViewport, interactionState: step.interactionState }).statePath;
    // A loop, because the extended name can itself be a name an earlier step declared.
    while (usedStatePaths.has(statePathFor(stateName))) stateName = `${stateName} ${flow.name} ${index + 1}`;
    usedStatePaths.add(statePathFor(stateName));
    const paths = await captureNamedUiState({
      page,
      sliceId: flow.name,
      stateName,
      viewport: effectiveViewport,
      interactionState: step.interactionState,
      fullPage: false,
      outputDir,
      repoRoot,
      // Hand the already-sliced window to this state's console.json (same attribution
      // as before when capture succeeds); the cursor already advanced above.
      captureConsole: sliceCapturedEvents ? () => consolePayload : undefined,
      metadata: { fixture: null, route: step.path ?? null, reviewHint: `Drive step "${stateName}" for the "${flow.name}" flow.` },
    });
    if (paths.axeSkipReason && !axeSkipLogged) {
      axeSkipLogged = true;
      log(paths.axeSkipReason);
    }
    return { ok: true, screenshotPath: paths.screenshotPath, statePath: paths.statePath, snapshotPath: paths.snapshotPath, axePath: paths.axePath, consolePath: paths.consolePath, ...(paths.axeSkipReason && { axeSkipReason: paths.axeSkipReason }), ...(paths.snapshotSkipReason && { snapshotSkipReason: paths.snapshotSkipReason }) };
  };
}

async function operate(options: Args, {
  stderr,
  importPlaywright,
  // Without a profile directory the launch gives a browser, not a context.
  launchBrowser = (launchOptions) => launchWebkit({ ...launchOptions, ...(importPlaywright && { importPlaywright }) }) as Promise<Browser>,
  readLightTrack = (args) => readLightTrackGrant(args as Parameters<typeof readLightTrackGrant>[0]),
}: CommandContext & Seams) {
  const stopped = (stopReason: string, extra = {}) => ({
    ok: false, stopped: true, stopReason, steps: [], captures: [], failures: [], caps: {},
    appUrl: options.appUrl ?? null, driveSession: null, rowManifest: [], logs: [], ...extra,
  });

  const light = options.profile === "light";
  if (light) {
    // Grant check before any browser launch: a light review stands in for the full flow walk only on a PR with a verified grant.
    const rawRepo = options.repo || detectRepoSlug(options.repoRoot);
    if (!rawRepo) throw parseError("Repo auto-detection failed. Set origin remote or use --repo.");
    const repo = normalizeRepoSlug(rawRepo, { errorMessage: "--repo must match <owner/name>" });
    const grant = await readLightTrack({ repo, pr: options.pr, boundary: "dispatch" });
    if (!grant.granted) {
      // No `failures` entry: a missing grant is no defect in the PR (see the unavailable-runner stop below).
      return stopped(`no verified light-track grant for PR #${options.pr} in ${repo}; run the drive without --profile for the full flow walk`, { recovery: grant.recovery ?? "operator" });
    }
  }

  const { config } = await loadDevLoopConfig({ repoRoot: options.repoRoot });
  const recipe = resolveUiReviewDriveRecipe(config);
  if (!recipe) {
    // Fail closed: no dev-login recipe => cannot authenticate => drive nothing.
    return stopped("no drive recipe: the branch declares no uiReview.login recipe (cannot authenticate)", {
      failures: [{ kind: "drive-recipe-missing", severity: MUST_FIX, message: "declare uiReview.login (loginUrl + submitSelector + successSelector) in .devloops" }],
    });
  }

  if (light && !recipe.light) {
    return stopped("no light recipe: the branch declares no uiReview.light matrix (states + viewports)", {
      failures: [{ kind: "drive-recipe-missing", severity: MUST_FIX, message: "declare uiReview.light (states + viewports, optional locales) in .devloops" }],
      recovery: "operator",
    });
  }

  const serverLogPath = recipe.serverLogPath ? path.resolve(options.repoRoot, recipe.serverLogPath) : null;
  const logTail = openServerLogTail(serverLogPath, { log: (msg: string) => { stderr.write(`[ui-review-drive] ${msg}\n`); } });

  // One id per drive run: advertised to the app on every request via the session
  // header so a cooperating app can tag the dev-DB rows a mutating step persists,
  // and stamped onto the emitted row manifest so teardown drops exactly those.
  const driveSession = randomUUID();

  let browser;
  try {
    browser = await launchBrowser({ repoRoot: options.repoRoot });
  } catch (err) {
    // An unavailable runner (Playwright or the WebKit binary absent) is a gap in
    // THIS machine's setup, not a defect in the PR — so it stops the walk with a
    // stated reason and deliberately carries NO `failures` entry. Stage 3 turns
    // every failure into a posted finding and never drops one, so emitting one
    // here would put a must-fix on someone's PR for a local missing install.
    // The EMPTY `failures` is what makes this contribute nothing downstream —
    // `stopped` alone is not that signal, since the missing-recipe stop above is
    // also `stopped: true` and its must-fix is only surfaced by threading it on.
    return stopped(toStopReason(err));
  }
  try {
    const log = (msg: string) => { stderr.write(`[ui-review-drive] ${msg}\n`); };
    // One browser context per session: the full drive opens one; the light drive opens one per locale.
    const openSession = async (locale: string | null, tail: ReturnType<typeof openServerLogTail>): ReturnType<LightSeams["openSession"]> => {
      const context = await browser.newContext({ extraHTTPHeaders: { [DRIVE_SESSION_HEADER]: driveSession }, ...(locale && { locale }) });
      const page = await context.newPage();
      const { getCapturedEvents, sliceCapturedEvents } = attachPageListeners(page);
      return {
        seams: {
          authenticate: async () => {
            const auth = await authenticate({ page, login: recipe.login, interstitials: recipe.interstitials });
            sliceCapturedEvents(); // login-window events stay out of the first state's console.json
            return auth;
          },
          dismissInterstitials: ({ interstitials }) => dismissInterstitials({ page, interstitials }),
          runStep: makeRunStep({ page, outputDir: options.outputDir, sliceCapturedEvents, repoRoot: options.repoRoot, log }),
          getCapturedEvents,
          readServerLogTail: () => tail.read(),
          log,
        },
        dispose: () => context.close(),
      };
    };
    return light
      ? await driveUiReviewLight(
        { light: recipe.light, appUrl: options.appUrl, login: recipe.login, interstitials: recipe.interstitials, serverLogExceptionPattern: recipe.serverLogExceptionPattern, caps: recipe.caps, driveSession },
        // A tail per locale: each read returns only the bytes appended since its own open, so no log line is classified twice.
        { openSession: (locale) => openSession(locale, openServerLogTail(serverLogPath, { log })), log },
      )
      : await driveUiReview(
        {
          appUrl: options.appUrl,
          login: recipe.login,
          flows: recipe.flows,
          interstitials: recipe.interstitials,
          changedPaths: options.changedPaths,
          serverLogExceptionPattern: recipe.serverLogExceptionPattern,
          caps: recipe.caps,
          driveSession,
        },
        (await openSession(null, logTail)).seams,
      );
  } finally {
    // The result is written after this function returns, so a failed close must not drop it.
    await browser.close().catch((err: Error) =>stderr.write(`[ui-review-drive] browser close failed: ${err?.message ?? err}\n`));
  }
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseUiReviewDriveCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
  outFile: (options) => options.out,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
