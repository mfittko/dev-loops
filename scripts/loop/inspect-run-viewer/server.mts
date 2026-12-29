import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_INBOX_MODE,
  DEFAULT_INBOX_PAGE,
  DEFAULT_INBOX_PAGE_SIZE,
  DEFAULT_INBOX_PR_STATE,
  DEFAULT_INBOX_UPDATED_WITHIN_DAYS,
  INBOX_MODE_FILTER_VALUES,
  INBOX_STATE_FILTER_VALUES,
  MAX_INBOX_RESULT_LIMIT,
  INSPECTION_GRAPH_BROWSER_ASSET_PATH,
  INSPECTION_GRAPH_BROWSER_ASSET_ROUTE,
} from "./constants.mts";
import { listListeningPidsForPort, normalizeCliRepoOption } from "./listener.mts";
import { renderHandoffEnvelopeSection } from "./handoff-envelope-renderer.mts";
import { renderLoopIterationMetrics } from "./status.mts";
import { escapeHtml } from "./shared.mts";
import {
  deriveInboxSignal,
  normalizeInboxSignal,
  renderInspectRunViewerHtml,
  renderTargetKey,
} from "./rendering.mts";
import {
  createInspectionViewerAdapter,
  describeRetryAfter,
  isRateLimitError,
  normalizeInspectionTarget,
  readRateLimitResetMs,
} from "../_inspect-run-viewer-adapter.mts";
import type { InboxEntry } from "../_inspect-run-viewer-adapter.mts";
import type { HandoffEnvelope } from "./handoff-envelope-renderer.mts";
import type { InboxSignal, LoopIterations, ViewerSnapshot, ViewerTarget } from "./shared.mts";
import { dedupeRepoSlugOptions, detectRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { buildDevLoopHandoffEnvelope } from "@dev-loops/core/loop/handoff-envelope";
import { runContextEnv } from "@dev-loops/core/loop/run-context";
import { loadDevLoopConfig } from "@dev-loops/core/config";

const execFile = promisify(execFileCallback);

export interface ViewerServerOptions {
  repo?: string;
  pr?: number | string | null;
  host?: string;
  port?: number;
  steeringStateFile?: string;
  copilotInputPath?: string;
  reviewerInputPath?: string;
}

type AdapterOptions = Pick<ViewerServerOptions, "steeringStateFile" | "copilotInputPath" | "reviewerInputPath">
  & { refresh?: boolean; includeLoopIterations?: boolean };

// The adapter methods the server calls. A replaced adapter may leave out the optional ones.
export interface ViewerAdapter {
  loadSnapshot(target: ViewerTarget, options: AdapterOptions): Promise<ViewerSnapshot | null | undefined>;
  loadLoopIterations?(target: ViewerTarget, options: AdapterOptions): Promise<LoopIterations | null | undefined>;
  listAssignedPullRequests?(options: AdapterOptions & { repo?: string; updatedWithinDays: number | null; limit: number; state: string; mode: string }): Promise<unknown>;
}

export interface ViewerServerDeps {
  adapter?: ViewerAdapter;
  loadInspectionGraphBrowserScriptImpl?: () => Promise<string>;
  logErrorImpl?: (error: unknown) => void;
  runResolverForTargetImpl?: (target: ViewerTarget, options: { repoRoot?: string; timeoutMs?: number }) => Promise<any>;
  loadDevLoopConfigImpl?: (options: { repoRoot: string }) => Promise<{ config: any; errors?: unknown[] }>;
  readRateLimitResetMsImpl?: (options: AdapterOptions) => Promise<number | null>;
}

interface Response {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

function makeAdapterOptions(options: ViewerServerOptions) {
  const adapterOptions: AdapterOptions = {};
  if (options.steeringStateFile !== undefined) {
    adapterOptions.steeringStateFile = options.steeringStateFile;
  }
  if (options.copilotInputPath !== undefined) {
    adapterOptions.copilotInputPath = options.copilotInputPath;
  }
  if (options.reviewerInputPath !== undefined) {
    adapterOptions.reviewerInputPath = options.reviewerInputPath;
  }
  return adapterOptions;
}

function setNoStore(response: Response) {
  response.setHeader("cache-control", "no-store");
}

function writeText(response: Response, statusCode: number, body: string, headers: Record<string, string> = {}) {
  setNoStore(response);
  response.statusCode = statusCode;
  for (const [name, value] of Object.entries(headers)) {
    response.setHeader(name, value);
  }
  response.end(body);
}

function writeJson(response: Response, statusCode: number, payload: unknown) {
  setNoStore(response);
  writeText(
    response,
    statusCode,
    `${JSON.stringify(payload, null, 2)}\n`,
    { "content-type": "application/json; charset=utf-8" },
  );
}

function writeHtml(response: Response, html: string) {
  setNoStore(response);
  writeText(response, 200, html, { "content-type": "text/html; charset=utf-8" });
}

function jsonErrorPayload(target: unknown, error: unknown) {
  return {
    ok: false,
    target,
    error: {
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

function requireSnapshotForJson(snapshot: ViewerSnapshot | null | undefined) {
  if (snapshot === null || snapshot === undefined) {
    throw new Error("inspection snapshot unavailable");
  }

  return snapshot;
}


type ExecFileImpl = (file: string, args: string[], options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr?: string }>;

export async function runResolverForTarget(target: ViewerTarget, { repoRoot = process.cwd(), timeoutMs = 30000, detectRepoSlugImpl = detectRepoSlug, execFileImpl = execFile as ExecFileImpl }: { repoRoot?: string; timeoutMs?: number; detectRepoSlugImpl?: (repoRoot: string) => string | null | undefined; execFileImpl?: ExecFileImpl } = {}) {
  if (typeof target.repo !== "string" || target.repo.trim().length === 0) {
    throw new Error("Cannot resolve handoff envelope: target repo is required");
  }
  // The resolver runs against the checkout at repoRoot, so a target in another repo has no envelope here.
  const checkoutSlug = detectRepoSlugImpl(repoRoot);
  if (!checkoutSlug || !repoSlugEquals(target.repo, checkoutSlug)) {
    return null;
  }
  // `--no-reconcile`: the viewer is read-only, and the resolver's post-emit board
  // self-heal is a write path whose gh fan-out dominated this call's wall time.
  const args = [fileURLToPath(new URL("../resolve-dev-loop-startup.mts", import.meta.url)), "--pr", String(target.pr), "--no-reconcile"];
  // Read-only envelope preview: never claims and must render PRs the operator
  // does not own, so the ownership gate is bypassed like every inspection path.
  const env = { ...process.env, ...runContextEnv("viewer-operator-tool"), DEVLOOPS_OWNERSHIP_BYPASS: "1" };
  let stdout;
  let stderr;
  try {
    ({ stdout, stderr } = await execFileImpl("node", args, { cwd: repoRoot, timeout: timeoutMs, env }));
  } catch (err: any) {
    // A closed or merged PR has no coordinator envelope: startup refuses it with a typed pr_not_open reason.
    let reason;
    // The refusal JSON is the last non-empty stderr line; a runtime warning line may precede it.
    try { reason = JSON.parse(String(err?.stderr ?? "").trim().split("\n").pop()!).reason; } catch { /* untyped failure */ }
    if (reason === "pr_not_open") return null;
    throw err;
  }
  try {
    return JSON.parse(stdout);
  } catch (_err) {
    const preview = (stdout || stderr || "").trim().slice(0, 300);
    throw new Error("Invalid resolver JSON output: " + preview);
  }
}

function malformedTarget(message: string, cause?: unknown) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code: "MALFORMED_TARGET" });
}

function parseUpdatedWithinDaysFromUrl(rawValue: string | null) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return DEFAULT_INBOX_UPDATED_WITHIN_DAYS;
  }
  const trimmed = rawValue.trim().toLowerCase();
  if (trimmed === "all") {
    return null;
  }
  if (/^\d+$/.test(trimmed) && Number(trimmed) > 0) {
    return Number(trimmed);
  }
  throw malformedTarget("updated must be a positive integer or 'all'");
}

function parseInboxPageFromUrl(rawValue: string | null) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return DEFAULT_INBOX_PAGE;
  }
  const trimmed = rawValue.trim().toLowerCase();
  if (/^\d+$/.test(trimmed) && Number(trimmed) > 0) {
    return Number(trimmed);
  }
  throw malformedTarget("page must be a positive integer");
}

function parseInboxStateFromUrl(rawValue: string | null) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return DEFAULT_INBOX_PR_STATE;
  }
  const trimmed = rawValue.trim().toLowerCase();
  if (INBOX_STATE_FILTER_VALUES.has(trimmed)) {
    return trimmed;
  }
  throw malformedTarget(`state must be one of: ${Array.from(INBOX_STATE_FILTER_VALUES).join(", ")}`);
}

function parseInboxModeFromUrl(rawValue: string | null) {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return DEFAULT_INBOX_MODE;
  }
  const trimmed = rawValue.trim().toLowerCase();
  if (INBOX_MODE_FILTER_VALUES.has(trimmed)) {
    return trimmed;
  }
  throw malformedTarget(`mode must be one of: ${Array.from(INBOX_MODE_FILTER_VALUES).join(", ")}`);
}

function normalizeRepoQueryParam(rawValue: string) {
  try {
    return normalizeCliRepoOption(rawValue);
  } catch (error) {
    throw malformedTarget(error instanceof Error ? error.message : String(error), error);
  }
}

function normalizeRequestedViewFromUrl(rawUrl: string | undefined, fixedRepo: string | null = null, fallbackTarget: ViewerTarget | null = null) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return {
      scopeFilter: fixedRepo,
      target: fallbackTarget,
      updatedWithinDays: DEFAULT_INBOX_UPDATED_WITHIN_DAYS,
      state: DEFAULT_INBOX_PR_STATE,
      mode: DEFAULT_INBOX_MODE,
      page: DEFAULT_INBOX_PAGE,
      pageExplicit: false,
    };
  }

  const url = new URL(rawUrl, "http://localhost");
  const requestedScope = url.searchParams.get("scope");
  const normalizedScope = requestedScope === null || requestedScope.trim().length === 0
    ? null
    : normalizeRepoQueryParam(requestedScope);
  const selectedRepo = url.searchParams.get("repo");
  const normalizedSelectedRepo = selectedRepo === null || selectedRepo.trim().length === 0
    ? null
    : normalizeRepoQueryParam(selectedRepo);

  if (fixedRepo !== null && normalizedScope !== null && !repoSlugEquals(normalizedScope, fixedRepo)) {
    throw malformedTarget("scope query param must match the repo-scoped viewer");
  }
  if (fixedRepo !== null && normalizedSelectedRepo !== null && !repoSlugEquals(normalizedSelectedRepo, fixedRepo)) {
    throw malformedTarget("repo query param must match the repo-scoped viewer");
  }

  const effectiveScope = fixedRepo ?? normalizedScope;
  const effectiveSelectedRepo = fixedRepo ?? normalizedSelectedRepo;
  const pr = url.searchParams.get("pr");
  if (pr !== null && effectiveSelectedRepo === null) {
    throw malformedTarget("repo is required when selecting a PR without --repo");
  }

  return {
    scopeFilter: effectiveScope,
    target: pr === null ? fallbackTarget : normalizeInspectionTarget({ repo: effectiveSelectedRepo, pr }),
    updatedWithinDays: parseUpdatedWithinDaysFromUrl(url.searchParams.get("updated")),
    state: parseInboxStateFromUrl(url.searchParams.get("state")),
    mode: parseInboxModeFromUrl(url.searchParams.get("mode")),
    page: parseInboxPageFromUrl(url.searchParams.get("page")),
    pageExplicit: url.searchParams.has("page"),
  };
}

function dedupeInboxEntries(entries: InboxEntry[]) {
  const seen = new Map<string, InboxEntry>();
  const deduped: InboxEntry[] = [];
  for (const entry of entries) {
    const key = renderTargetKey(entry.target);
    const existing = seen.get(key);
    if (existing) {
      if ((existing.title === null || existing.title === undefined) && entry.title) {
        existing.title = entry.title;
      }
      if ((existing.updatedAt === null || existing.updatedAt === undefined) && entry.updatedAt) {
        existing.updatedAt = entry.updatedAt;
      }
      if ((existing.signal === null || existing.signal === undefined || existing.signal === "unknown") && entry.signal) {
        existing.signal = normalizeInboxSignal(entry.signal);
      }
      continue;
    }
    const normalizedEntry = {
      target: entry.target,
      title: entry.title ?? null,
      updatedAt: entry.updatedAt ?? null,
      signal: normalizeInboxSignal(entry.signal),
    };
    seen.set(key, normalizedEntry);
    deduped.push(normalizedEntry);
  }
  return deduped;
}

function collectScopeOptions(entries: InboxEntry[], { selectedTarget = null, scopeFilter = null }: { selectedTarget?: ViewerTarget | null; scopeFilter?: string | null } = {}) {
  const repos: string[] = [];
  if (typeof scopeFilter === "string") {
    repos.push(scopeFilter);
  }
  if (selectedTarget?.repo) {
    repos.push(selectedTarget.repo);
  }
  for (const entry of entries) {
    if (entry?.target?.repo) {
      repos.push(entry.target.repo);
    }
  }
  return dedupeRepoSlugOptions(repos).sort((left, right) => left.localeCompare(right));
}

// node or bun, debugger flags, then the script it runs. Other flags may take the script as their value.
const VIEWER_COMMAND_LINE = /^((?:.*?\/)?(?:node|bun))(?:\s+--inspect(?:-brk|-wait)?(?:=\S+)?)*\s+((?:\/.*?\/|\S*\/)?inspect-run-viewer\.m[jt]s)(?=\s|$)/;

// A failed or empty read is no proof of a viewer.
async function isViewerProcess(pid: number, execFileImpl: ExecFileImpl) {
  try {
    const { stdout } = await execFileImpl("ps", ["-ww", "-o", "command=", "-p", String(pid)], { timeout: 5000 });
    // ps joins arguments with spaces, so a path with a space counts only when that absolute file exists.
    const paths = VIEWER_COMMAND_LINE.exec(stdout.trim())?.slice(1);
    return paths !== undefined && paths.every((file) => !/\s/.test(file) || (file.startsWith("/") && existsSync(file)));
  } catch {
    return false;
  }
}

export async function restartExistingPortListener(
  port: number,
  {
    execFileImpl = execFile as ExecFileImpl,
    listListeningPidsImpl = listListeningPidsForPort,
    killProcessImpl = (pid, signal) => process.kill(pid, signal),
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs = 1500,
    pollIntervalMs = 50,
  }: {
    execFileImpl?: ExecFileImpl;
    listListeningPidsImpl?: (port: number) => Promise<number[]>;
    killProcessImpl?: (pid: number, signal: NodeJS.Signals) => unknown;
    sleepImpl?: (ms: number) => Promise<unknown>;
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
) {
  const pids = (await listListeningPidsImpl(port)).filter((pid) => pid !== process.pid);
  if (pids.length === 0) {
    return [];
  }

  // Check every listener before the first signal. An unverified process that left the port gets none.
  const viewers = [];
  for (const pid of pids) {
    if (await isViewerProcess(pid, execFileImpl)) {
      viewers.push(pid);
    } else if ((await listListeningPidsImpl(port)).includes(pid)) {
      throw new Error(`--restart stopped nothing: process ${pid} on port ${port} is not an inspect-run viewer, or its command line cannot be read. Stop that program or choose another --port.`);
    }
  }

  for (const pid of viewers) {
    try {
      killProcessImpl(pid, "SIGTERM");
    } catch (error: any) {
      if (error?.code !== "ESRCH") {
        throw error;
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remainingListeners = (await listListeningPidsImpl(port)).filter((pid) => pid !== process.pid);
    if (remainingListeners.length === 0) {
      return viewers;
    }
    await sleepImpl(pollIntervalMs);
  }

  throw new Error(`--restart could not stop existing listener on port ${port}`);
}

export function createInspectRunViewerServer(options: ViewerServerOptions, deps: ViewerServerDeps = {}) {
  const adapter: ViewerAdapter = deps.adapter ?? createInspectionViewerAdapter();
  const loadGraphBrowserScriptImpl = deps.loadInspectionGraphBrowserScriptImpl
    ?? (() => readFile(INSPECTION_GRAPH_BROWSER_ASSET_PATH, "utf8"));
  const logErrorImpl = deps.logErrorImpl ?? (() => {});
  // Seams for the three subprocess-spawning paths. Without them a unit test that
  // walks the rate-limit branch really runs `gh api -i graphql` (one GraphQL
  // point per run, unbounded wall time), and nothing can assert that the page
  // render does NOT spawn the resolver.
  const runResolverForTargetImpl = deps.runResolverForTargetImpl ?? runResolverForTarget;
  const loadDevLoopConfigImpl = deps.loadDevLoopConfigImpl ?? loadDevLoopConfig;
  const readRateLimitResetMsImpl = deps.readRateLimitResetMsImpl ?? readRateLimitResetMs;
  const fixedRepo = options.repo === undefined ? null : normalizeCliRepoOption(options.repo);
  const fallbackTarget = options.pr === undefined || options.pr === null || fixedRepo === null
    ? null
    : normalizeInspectionTarget({ repo: fixedRepo, pr: options.pr });
  const adapterOptions = makeAdapterOptions(options);
  const supportsAssignedInbox = options.copilotInputPath === undefined && options.reviewerInputPath === undefined;
  const jsonErrorTarget = fallbackTarget ?? { repo: fixedRepo, pr: null };
  const cachedInboxSignals = new Map<string, InboxSignal>();
  const CACHED_INBOX_SIGNALS_MAX = 200;
  // The handoff envelope needs a full resolver spawn (tens of seconds), so the
  // page render never waits on it: it renders whatever is already cached, and
  // the resolve happens only when the operator opens the handoff tab and the
  // client fetches `/handoff-envelope.html`. `/handoff-envelope.json` still
  // resolves synchronously for callers that want the envelope itself.
  const handoffEnvelopeCache = new Map<string, { cachedAt: number; envelope: HandoffEnvelope | null }>();
  const HANDOFF_ENVELOPE_CACHE_TTL_MS = 5 * 60 * 1000;
  const RATE_LIMIT_PROBE_TTL_MS = 60 * 1000;
  let rateLimitResetProbe: { promise: Promise<number | null>; expiresAt: number } | null = null;
  function setCachedInboxSignal(key: string, value: InboxSignal) {
    if (cachedInboxSignals.size >= CACHED_INBOX_SIGNALS_MAX) {
      cachedInboxSignals.delete(cachedInboxSignals.keys().next().value!);
    }
    cachedInboxSignals.set(key, value);
  }

  // Returns the ENTRY, not the envelope: a target whose envelope legitimately
  // resolves to null must still count as a hit, or the 5-minute cache never
  // suppresses anything and every handoff-tab open re-spawns the resolver.
  function readCachedHandoffEnvelope(target: ViewerTarget) {
    const entry = handoffEnvelopeCache.get(renderTargetKey(target));
    if (!entry || (Date.now() - entry.cachedAt) > HANDOFF_ENVELOPE_CACHE_TTL_MS) {
      return null;
    }
    return entry;
  }

  function writeCachedHandoffEnvelope(target: ViewerTarget, envelope: HandoffEnvelope | null) {
    handoffEnvelopeCache.set(renderTargetKey(target), { cachedAt: Date.now(), envelope });
  }

  // One in-flight warm per target: repeated renders never stack resolver spawns.
  const handoffEnvelopeWarming = new Map<string, Promise<HandoffEnvelope | null>>();
  function warmHandoffEnvelope(target: ViewerTarget) {
    const key = renderTargetKey(target);
    const inFlight = handoffEnvelopeWarming.get(key);
    if (inFlight) {
      return inFlight;
    }
    const warming = (async () => {
      // The handoff tab shows a status line while this runs, so it gets a
      // generous timeout instead of the request-path one it used to time out
      // against.
      const resolverResult = await runResolverForTargetImpl(target, { repoRoot: process.cwd(), timeoutMs: 120000 });
      if (!resolverResult || resolverResult.bundleKind !== "resolved") {
        return null;
      }
      const { config: devLoopConfig, errors: configErrors } = await loadDevLoopConfigImpl({ repoRoot: process.cwd() });
      if (configErrors && configErrors.length > 0) {
        return null;
      }
      return buildDevLoopHandoffEnvelope(
        resolverResult,
        devLoopConfig,
        {},
        { repoSlug: target.repo },
      );
    })()
      .then((built) => {
        const envelope = built as HandoffEnvelope | null;
        writeCachedHandoffEnvelope(target, envelope);
        return envelope;
      })
      .catch((error) => {
        logErrorImpl(Object.assign(new Error("handoff envelope resolution failed"), { cause: error }));
        return null;
      })
      .finally(() => {
        handoffEnvelopeWarming.delete(key);
      });
    handoffEnvelopeWarming.set(key, warming);
    return warming;
  }

  async function resolveHandoffEnvelopeForFragment(target: ViewerTarget) {
    const cached = readCachedHandoffEnvelope(target);
    return cached ? cached.envelope : warmHandoffEnvelope(target);
  }

  const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" };
  async function respondWithFragment(requestPath: string, target: ViewerTarget | null, response: Response) {
    const roundMetrics = requestPath === "/round-metrics.html";
    if (target === null) {
      writeText(
        response,
        400,
        roundMetrics
          ? "<p>Select a PR first.</p>"
          : "<section class=\"viewer-card\"><h3>Agent handoff</h3><p>Select a PR first.</p></section>",
        HTML_HEADERS,
      );
      return;
    }
    try {
      // Feature-detected like every other optional adapter method here: an
      // injected adapter without this one (every pre-existing one) must render
      // the route's own empty state, not a raw `... is not a function` string.
      const loadLoopIterations = typeof adapter.loadLoopIterations === "function"
        ? adapter.loadLoopIterations.bind(adapter)
        : async () => null;
      const body = roundMetrics
        ? renderLoopIterationMetrics(await loadLoopIterations(target, adapterOptions) ?? null)
        : renderHandoffEnvelopeSection(await resolveHandoffEnvelopeForFragment(target));
      writeText(response, 200, body, HTML_HEADERS);
    } catch (error) {
      logErrorImpl(error);
      const message = escapeHtml(error instanceof Error ? error.message : String(error));
      writeText(
        response,
        500,
        roundMetrics
          ? `<p>Round metrics unavailable: ${message}</p>`
          : `<section class="viewer-card"><h3>Agent handoff</h3><p>${message}</p></section>`,
        HTML_HEADERS,
      );
    }
  }

  return createServer(async (request, response) => {
    try {
      const requestPath = request.url ? new URL(request.url, "http://localhost").pathname : "/";
      const method = request.method ?? "GET";

      if (requestPath === "/favicon.ico") {
        response.statusCode = 204;
        response.end();
        return;
      }

      // Liveness only: answered from memory, never touches `gh`. The managed
      // launcher polls this instead of rendering the dashboard to prove the
      // port is up.
      if (requestPath === "/healthz") {
        writeText(response, 200, "ok\n", { "content-type": "text/plain; charset=utf-8" });
        return;
      }

      if (requestPath !== "/" && requestPath !== "/snapshot.json" && requestPath !== "/handoff-envelope.json" && requestPath !== "/handoff-envelope.html" && requestPath !== "/round-metrics.html" && requestPath !== INSPECTION_GRAPH_BROWSER_ASSET_ROUTE) {
        writeText(response, 404, "Not Found", {
          "content-type": "text/plain; charset=utf-8",
        });
        return;
      }

      if (method !== "GET") {
        writeText(response, 405, "Method Not Allowed", {
          allow: "GET",
          "content-type": "text/plain; charset=utf-8",
        });
        return;
      }

      if (requestPath === INSPECTION_GRAPH_BROWSER_ASSET_ROUTE) {
        try {
          const graphBrowserScript = await loadGraphBrowserScriptImpl();
          writeText(response, 200, graphBrowserScript, {
            "content-type": "application/javascript; charset=utf-8",
          });
        } catch (error) {
          logErrorImpl(error);
          writeText(response, 500, "Inspection graph browser asset unavailable", {
            "content-type": "text/plain; charset=utf-8",
          });
        }
        return;
      }

      let requestedView;
      try {
        requestedView = normalizeRequestedViewFromUrl(request.url, fixedRepo, fallbackTarget);
      } catch (error: any) {
        if (requestPath === "/snapshot.json" && error?.code === "MALFORMED_TARGET") {
          writeJson(response, 400, jsonErrorPayload(jsonErrorTarget, error));
          return;
        }
        throw error;
      }

      // `?refresh=1` forces a live re-fetch of the SELECTED target on the page
      // render only. The inbox listing and every other cached target are
      // untouched, and the JSON routes stay behind the cache so a polling client
      // or a bookmarked `?refresh=1` URL cannot re-run the fan-out per request.
      const selectedTargetOptions = requestPath === "/"
        && typeof request.url === "string"
        && new URL(request.url, "http://localhost").searchParams.get("refresh") === "1"
        ? { ...adapterOptions, refresh: true }
        : adapterOptions;

      // Both fragment routes are parameterized by their OWN `?repo=&pr=` and
      // render data for THAT pr. When the URL omits `pr` they fall back to the
      // startup `--pr` target (the same default `/` renders), never to an inbox
      // lookup; with no startup target a missing or unparseable target is a 400
      // rather than a 200 carrying a different PR's data. Answering here, before
      // the inbox query, also keeps a fragment fetch off `gh search` entirely.
      if (requestPath === "/round-metrics.html" || requestPath === "/handoff-envelope.html") {
        await respondWithFragment(requestPath, requestedView.target, response);
        return;
      }

      const listAssignedPullRequests = typeof adapter.listAssignedPullRequests === "function"
        ? adapter.listAssignedPullRequests.bind(adapter)
        : async () => [];
      const normalizeAssignedEntries = (rawEntries: unknown): InboxEntry[] => (Array.isArray(rawEntries)
        ? rawEntries.flatMap((entry) => {
          try {
            if (entry && typeof entry === "object" && entry.target) {
              return [{
                target: normalizeInspectionTarget(entry.target),
                title: entry.title ?? null,
                updatedAt: entry.updatedAt ?? null,
                signal: normalizeInboxSignal(entry.signal),
              }];
            }
            return [{ target: normalizeInspectionTarget(entry), title: null, updatedAt: null, signal: "unknown" }];
          } catch {
            return [];
          }
        })
        : []);

      let assignedEntries: InboxEntry[] = [];
      let scopeSourceEntries: InboxEntry[] = [];
      // A failed inbox query (rate limit, auth, network) used to render exactly
      // like a genuinely empty inbox. Keep it and surface it on the page.
      let inboxError: Error | null = null;
      // A JSON request that names a PR discards the inbox, so only the page and target-less requests search.
      if (supportsAssignedInbox && (requestedView.target === null || requestPath === "/")) {
        try {
          const loadAssignedEntries = (repo?: string) => listAssignedPullRequests({
            ...adapterOptions,
            repo,
            updatedWithinDays: requestedView.updatedWithinDays,
            limit: MAX_INBOX_RESULT_LIMIT,
            state: requestedView.state,
            mode: requestedView.mode,
          });
          if (fixedRepo !== null || requestedView.scopeFilter === null) {
            assignedEntries = normalizeAssignedEntries(await loadAssignedEntries(fixedRepo ?? undefined));
            scopeSourceEntries = assignedEntries;
          } else {
            const [rawScopeEntries, rawAssignedEntries] = await Promise.all([
              loadAssignedEntries(undefined),
              loadAssignedEntries(requestedView.scopeFilter),
            ]);
            scopeSourceEntries = normalizeAssignedEntries(rawScopeEntries);
            assignedEntries = normalizeAssignedEntries(rawAssignedEntries);
          }
        } catch (error) {
          logErrorImpl(error);
          inboxError = error instanceof Error ? error : new Error(String(error));
          // A rate-limited operator's first question is "when can I retry?".
          // The reset moment does not move, so the probe is cached: a rate-limited
          // viewer must not spend a call per render asking about its own limit.
          if (isRateLimitError(inboxError)) {
            // Cache the PROMISE, not the settled value: assigning only after the
            // await let every concurrent render (two tabs auto-reloading on the
            // same tick) start its own probe, each spending budget the operator
            // has already run out of. Same promise-caching rule as every other
            // cache here.
            if (rateLimitResetProbe === null || Date.now() > rateLimitResetProbe.expiresAt) {
              const promise = readRateLimitResetMsImpl({ ...adapterOptions });
              rateLimitResetProbe = { promise, expiresAt: Date.now() + RATE_LIMIT_PROBE_TTL_MS };
              promise.catch(() => {
                if (rateLimitResetProbe?.promise === promise) {
                  rateLimitResetProbe = null;
                }
              });
            }
            const retryHint = describeRetryAfter(await rateLimitResetProbe.promise);
            if (retryHint !== null) {
              inboxError = new Error(`${inboxError.message} ${retryHint}`);
            }
          }
          assignedEntries = [];
          scopeSourceEntries = [];
        }
      }

      const requestedPage = requestedView.page ?? DEFAULT_INBOX_PAGE;
      const selectedTargetMatches = requestedView.target !== null
        && assignedEntries.some((entry) => renderTargetKey(entry.target) === renderTargetKey(requestedView.target));
      const effectiveSelectedTarget = supportsAssignedInbox && requestedView.target !== null
        ? (assignedEntries.length === 0 || selectedTargetMatches ? requestedView.target : null)
        : requestedView.target;
      const selectedIndex = effectiveSelectedTarget === null
        ? -1
        : assignedEntries.findIndex((entry) => renderTargetKey(entry.target) === renderTargetKey(effectiveSelectedTarget));
      const totalPages = Math.max(1, Math.ceil(assignedEntries.length / DEFAULT_INBOX_PAGE_SIZE));
      const explicitRequestedPage = requestedView.pageExplicit === true;
      const effectivePage = !explicitRequestedPage && selectedIndex >= 0
        ? (Math.floor(selectedIndex / DEFAULT_INBOX_PAGE_SIZE) + 1)
        : Math.min(Math.max(requestedPage, DEFAULT_INBOX_PAGE), totalPages);
      const pageStart = (effectivePage - 1) * DEFAULT_INBOX_PAGE_SIZE;
      const pagedEntries = assignedEntries.slice(pageStart, pageStart + DEFAULT_INBOX_PAGE_SIZE);
      const requestTarget = requestedView.target ?? effectiveSelectedTarget ?? pagedEntries[0]?.target ?? null;

      if (requestPath === "/handoff-envelope.json") {
        if (requestTarget === null) {
          writeJson(response, 400, jsonErrorPayload(jsonErrorTarget, new Error("handoff-envelope.json requires ?pr=<number> when no PR is currently selected")));
          return;
        }
        try {
          const envelope = await resolveHandoffEnvelopeForFragment(requestTarget);
          if (envelope === null) {
            writeJson(response, 400, { ok: false, target: requestTarget, error: { message: "Handoff envelope unavailable for this target." } });
            return;
          }
          writeJson(response, 200, envelope);
        } catch (error) {
          writeJson(response, 500, jsonErrorPayload(requestTarget, error));
        }
        return;
      }

      if (requestPath === "/snapshot.json") {
        if (requestTarget === null) {
          writeJson(response, 400, jsonErrorPayload(jsonErrorTarget, new Error("snapshot.json requires ?pr=<number> when no PR is currently selected")));
          return;
        }
        try {
          const snapshot = requireSnapshotForJson(await adapter.loadSnapshot(requestTarget, selectedTargetOptions));
          setCachedInboxSignal(renderTargetKey(requestTarget), deriveInboxSignal(snapshot));
          writeJson(response, 200, snapshot);
        } catch (error) {
          writeJson(response, 500, jsonErrorPayload(requestTarget, error));
        }
        return;
      }

      const inboxEntries = dedupeInboxEntries(pagedEntries);

      let snapshot: ViewerSnapshot | null | undefined = null;
      let handoffEnvelope: HandoffEnvelope | null = null;
      let error: Error | null = null;
      if (requestTarget !== null) {
        try {
          // Page render skips the loop-iteration fan-out (6 of ~20 gh calls);
          // the client pulls it from /round-metrics.html after first paint.
          snapshot = await adapter.loadSnapshot(requestTarget, { ...selectedTargetOptions, includeLoopIterations: false });
          if (snapshot !== null && snapshot !== undefined) {
            setCachedInboxSignal(renderTargetKey(requestTarget), deriveInboxSignal(snapshot));
          }
        } catch (caught) {
          error = caught instanceof Error ? caught : new Error(String(caught));
        }
        // Served lazily to the handoff tab via /handoff-envelope.html, so the
        // page render never waits on a resolver spawn.
        handoffEnvelope = readCachedHandoffEnvelope(requestTarget)?.envelope ?? null;
      }

      // The list row and the detail banner share this rule; the selected PR can be on another page.
      const listSignal = (entry: InboxEntry) =>
        normalizeInboxSignal(cachedInboxSignals.get(renderTargetKey(entry.target)), normalizeInboxSignal(entry.signal));
      const selectedEntry = requestTarget === null
        ? undefined
        : dedupeInboxEntries(assignedEntries).find((entry) => renderTargetKey(entry.target) === renderTargetKey(requestTarget));

      const inboxItems = inboxEntries.map((inboxEntry) => {
        const inboxTarget = inboxEntry.target;
        const inboxTargetKey = renderTargetKey(inboxTarget);
        const selected = requestTarget !== null && inboxTargetKey === renderTargetKey(requestTarget);
        return {
          target: inboxTarget,
          title: inboxEntry.title ?? `PR #${inboxTarget.pr}`,
          updatedAt: inboxEntry.updatedAt ?? null,
          signal: listSignal(inboxEntry),
          snapshot: selected ? (snapshot ?? null) : null,
        };
      });

      const html = renderInspectRunViewerHtml({
        repo: requestedView.scopeFilter,
        target: requestTarget,
        snapshot: snapshot ?? null,
        handoffEnvelope,
        error,
        inboxError: inboxError === null ? null : inboxError.message,
        inboxItems,
        selectedTitle: selectedEntry?.title ?? null,
        selectedSignal: selectedEntry ? listSignal(selectedEntry) : null,
        scopeOptions: collectScopeOptions(scopeSourceEntries, { selectedTarget: requestTarget, scopeFilter: requestedView.scopeFilter }),
        inboxUpdatedWithinDays: requestedView.updatedWithinDays,
        inboxState: requestedView.state,
        inboxMode: requestedView.mode,
        inboxPage: effectivePage,
        inboxTotalPages: totalPages,
      });
      writeHtml(response, html);
    } catch (caught: any) {
      const message = caught instanceof Error ? caught.message : String(caught);
      const malformedRequest = /invalid url|uri malformed/i.test(message) || caught?.code === "MALFORMED_TARGET";
      writeText(
        response,
        malformedRequest ? 400 : 500,
        malformedRequest ? "Bad Request" : "Internal Server Error",
        { "content-type": "text/plain; charset=utf-8" },
      );
    }
  });
}
