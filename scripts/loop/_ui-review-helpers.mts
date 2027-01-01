/**
 * The page helpers and result readers that more than one UI review or usability
 * module uses. A library: it imports no command.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { driveUiReview, PAGE_ERROR_STACK_MAX_CHARS } from "@dev-loops/core/loop/ui-review-drive";
import type { Page } from "@playwright/test";
import { buildNamedUiStateArtifactPaths, captureNamedUiState } from "./ui-review-capture.mts";

type DriveSeams = NonNullable<Parameters<typeof driveUiReview>[1]>;
type RunStepInput = Parameters<DriveSeams["runStep"]>[0];
type Step = RunStepInput["step"] & { selector: string; value?: string; event?: string; interactionState?: string };

export interface CapturedEvents {
  responses: { url?: string; status: number }[];
  requestFailures: { url?: string; failure: string | null }[];
  pageErrors: { message: string; stack: string | null }[];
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

/** The `loop info` script is a same-dir sibling (both live in scripts/loop/). */
export const LOOP_INFO_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "info.mts");

/** Bound a prior-stage result read, matching the PR diff fetch's maxBuffer. */
const MAX_RESULT_BYTES = 16 * 1024 * 1024;

/** The inline value of a flag that authorizes a destructive step: `=false`, `=0` and `=no` do not authorize it. */
export const readDestructiveAck = (value: string) => !/^(false|0|no)$/iu.test(value.trim());

/** Read + parse a prior-stage result JSON, bounded. Returns null ONLY for a
 * genuinely OMITTED path (`file === undefined`); a SUPPLIED path that can't be
 * stat/read/parsed FAILS CLOSED (throws `parseError`). A supplied-but-unreadable
 * path silently nulled would let a stage proceed on an incomplete ledger. */
export function readResultJson(file: string | undefined, parseError: (message: string) => Error) {
  if (file === undefined) return null;
  let size;
  try {
    size = statSync(file).size;
  } catch (err) {
    throw parseError(`cannot read ${file}: ${((err as Error).message ?? err).toString()}`);
  }
  if (size > MAX_RESULT_BYTES) throw parseError(`${file} is too large (${size} bytes > ${MAX_RESULT_BYTES} cap)`);
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Reuse PR state from `loop info --pr --json` rather than re-fetching ad hoc. */
export function loadLoopInfo(pr: number, repo: string, cwd: string) {
  const raw = execFileSync(process.execPath, [LOOP_INFO_SCRIPT, "--pr", String(pr), "--repo", repo, "--json"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw);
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
        await page.goto(new URL(step.path ?? "/", appUrl!).toString(), { waitUntil: "domcontentloaded" });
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
    const statePathFor = (name: string) => buildNamedUiStateArtifactPaths({ outputDir, sliceId: flow.name, stateName: name, viewport: effectiveViewport, interactionState: step.interactionState }).statePath;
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
