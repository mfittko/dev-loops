import { parseRepoSlugParts } from "@dev-loops/core/github/repo-slug";
import { inspectRun, inspectRunLoopIterations } from "./_inspect-run.mts";
import type { InspectRunOptions } from "./_inspect-run.mts";
import {
  DEFAULT_INBOX_MODE,
  DEFAULT_INBOX_PAGE_SIZE,
  DEFAULT_INBOX_PR_STATE,
  DEFAULT_INBOX_UPDATED_WITHIN_DAYS,
  INBOX_MODE_FILTER_VALUES,
  INBOX_STATE_FILTER_VALUES,
  MAX_INBOX_RESULT_LIMIT,
} from "./inspect-run-viewer/constants.mts";
import { inboxSignalFromListFacts } from "./inspect-run-viewer/run-state.mts";
import type { InboxSignal, ViewerTarget } from "./inspect-run-viewer/shared.mts";
import { createGitHubClient, searchPullRequests } from "@dev-loops/core/github/rest-reads";
import { normalizeCliRepoOption } from "./inspect-run-viewer/listener.mts";
const ASSIGNED_PR_LIST_CACHE_TTL_MS = 15_000;
// Inbox dot signals (review state, check state) move far more slowly than the
// list, so they outlive the list cache and keep a list refresh at one call.
const SIGNAL_KEY_CACHE_TTL_MS = 5 * 60 * 1000;
// One snapshot costs ~20 GitHub requests (copilot evidence + reviewer evidence
// + the loop-iteration fan-out), and every page render, inbox click and
// snapshot.json fetch asks for it again. Cache per target for the same window as
// the inbox list; the shortest auto-reload period is 60s, so auto-reload never
// serves a cached snapshot. `loadSnapshot(target, { refresh: true })` bypasses
// it for the selected PR only.
const SNAPSHOT_CACHE_TTL_MS = 15_000;
// A snapshot has no deadline of its own, so a hung read or a long rate-limit wait yields a
// promise that does not settle in time. Without a ceiling that entry owns its cache key for the
// process lifetime and every later render for that PR joins the hung promise.
// Far above the TTL so a merely slow fan-out is still shared, not re-run.
const SNAPSHOT_INFLIGHT_CEILING_MS = 120_000;
/** One inbox search: the search qualifiers and the row limit. */
export interface InboxSearch { qualifiers: string[]; limit: number }

async function searchInbox(search: InboxSearch, { env }: { env: NodeJS.ProcessEnv }): Promise<unknown> {
  return searchPullRequests(await createGitHubClient({ env }), search);
}

// A rate-limit window longer than a day is not a rate limit, it is a bad header.
// The cap also keeps `new Date(resetMs).toISOString()` below the RangeError
// threshold: an absurd reset value would otherwise throw from inside the request
// handler and replace the whole dashboard with `Internal Server Error`.
const MAX_RETRY_HINT_MS = 24 * 60 * 60 * 1000;

export function describeRetryAfter(resetMs: number | null | undefined, nowMs = Date.now()) {
  if (typeof resetMs !== "number" || !Number.isFinite(resetMs) || resetMs <= nowMs) {
    return null;
  }
  if ((resetMs - nowMs) > MAX_RETRY_HINT_MS) {
    return null;
  }
  const minutes = Math.ceil((resetMs - nowMs) / 60_000);
  const clock = new Date(resetMs).toISOString().slice(11, 16);
  return `Retry in ~${minutes} min (resets at ${clock} UTC).`;
}

function malformedTargetError(message: string) {
  return Object.assign(new Error(message), { code: "MALFORMED_TARGET" });
}
function parsePositivePr(value: unknown) {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  throw malformedTargetError("target.pr must be a positive integer");
}
function parseUpdatedWithinDays(value: unknown) {
  if (value === undefined || value === "") {
    return DEFAULT_INBOX_UPDATED_WITHIN_DAYS;
  }
  if (value === null || value === "all") {
    return null;
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  throw malformedTargetError("updatedWithinDays must be a positive integer or 'all'");
}
function parseResultLimit(value: unknown) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_INBOX_PAGE_SIZE;
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return Math.min(value, MAX_INBOX_RESULT_LIMIT);
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Math.min(Number(value), MAX_INBOX_RESULT_LIMIT);
  }
  throw malformedTargetError(`limit must be a positive integer <= ${MAX_INBOX_RESULT_LIMIT}`);
}
function parseFilter(value: unknown, name: string, allowed: ReadonlySet<string>, fallback: string) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (allowed.has(normalized)) {
    return normalized;
  }
  throw malformedTargetError(`${name} must be one of: ${[...allowed].join(", ")}`);
}
function formatUtcDateDaysAgo(daysAgo: number, nowMs: number) {
  const date = new Date(nowMs - (daysAgo * 24 * 60 * 60 * 1000));
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
interface SearchQuery {
  repoSlug: string;
  mode: string;
  state: string;
  updatedWithinDays: number | null;
  limit: number;
  review?: string;
  checks?: string;
  nowMs?: number;
}
export interface InboxEntry {
  target: ViewerTarget;
  title: string | null;
  updatedAt: string | null;
  signal: InboxSignal;
}
interface ListOptions {
  repo?: unknown;
  limit?: unknown;
  updatedWithinDays?: unknown;
  state?: unknown;
  mode?: unknown;
  env?: NodeJS.ProcessEnv;
}
type SnapshotOptions = Omit<InspectRunOptions, "repo" | "pr"> & { refresh?: boolean };
type SignalSets = { attention: Set<string>; pending: Set<string>; ready: Set<string> };
const MODE_QUALIFIERS: Record<string, string> = { assignee: "assignee:@me", reviewer: "review-requested:@me" };
function buildPrSearch({
  repoSlug,
  mode,
  state,
  updatedWithinDays,
  limit,
  review,
  checks,
  nowMs = Date.now(),
}: SearchQuery): InboxSearch {
  return {
    qualifiers: [
      MODE_QUALIFIERS[mode] ?? "involves:@me",
      repoSlug && `repo:${repoSlug}`,
      state !== "all" && `state:${state}`,
      review && `review:${review}`,
      checks && `status:${checks}`,
      updatedWithinDays !== null && `updated:>=${formatUtcDateDaysAgo(updatedWithinDays, nowMs)}`,
    ].filter((part): part is string => Boolean(part)),
    limit,
  };
}
function renderSearchEntryKey(repo: string, pr: number) {
  return `${String(repo).toLowerCase()}#${String(pr)}`;
}
function createEntryKeySet(payload: unknown, toRepoSlugImpl: (repository: any) => string | null) {
  const keys = new Set<string>();
  if (!Array.isArray(payload)) {
    return keys;
  }
  for (const item of payload) {
    const repo = toRepoSlugImpl(item?.repository);
    if (repo === null) {
      continue;
    }
    try {
      const normalizedTarget = normalizeInspectionTarget({ repo, pr: item?.number });
      keys.add(renderSearchEntryKey(normalizedTarget.repo, normalizedTarget.pr));
    } catch {
      continue;
    }
  }
  return keys;
}
function normalizeSearchState(value: unknown) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (normalized === "open" || normalized === "closed" || normalized === "merged") {
    return normalized;
  }
  return DEFAULT_INBOX_PR_STATE;
}
export function normalizeInspectionTarget(target: any): ViewerTarget {
  if (target === null || typeof target !== "object") {
    throw malformedTargetError("target must be an object with repo and pr");
  }
  let repo;
  try {
    repo = normalizeCliRepoOption(target.repo);
  } catch (error) {
    throw malformedTargetError(error instanceof Error ? error.message : String(error));
  }
  return {
    repo,
    pr: parsePositivePr(target.pr),
  };
}
// Options that change what a snapshot contains; everything else (e.g. `refresh`)
// is transport-level and must not split the cache.
function snapshotCacheKey(target: ViewerTarget, options: SnapshotOptions) {
  return JSON.stringify([
    target.repo.toLowerCase(),
    target.pr,
    options.steeringStateFile ?? null,
    options.copilotInputPath ?? null,
    options.reviewerInputPath ?? null,
    options.includeLoopIterations !== false,
  ]);
}
export function createInspectionViewerAdapter({
  inspectRunImpl = inspectRun,
  inspectRunLoopIterationsImpl = inspectRunLoopIterations,
  searchImpl = searchInbox,
  nowImpl = () => Date.now(),
  snapshotCacheTtlMs = SNAPSHOT_CACHE_TTL_MS,
  snapshotInflightCeilingMs = SNAPSHOT_INFLIGHT_CEILING_MS,
} = {}) {
  const toRepoSlug = (repository: any): string | null => {
    if (repository === null || typeof repository !== "object") {
      return null;
    }
    if (typeof repository.nameWithOwner === "string" && repository.nameWithOwner.trim().length > 0) {
      return repository.nameWithOwner.trim();
    }
    const ownerLogin = typeof repository.owner?.login === "string" ? repository.owner.login.trim() : "";
    const repoName = typeof repository.name === "string" ? repository.name.trim() : "";
    if (ownerLogin.length === 0 || repoName.length === 0) {
      return null;
    }
    return `${ownerLogin}/${repoName}`;
  };
  const assignedPrListCache = new Map<string, { cachedAt: number; payload: InboxEntry[] }>();
  const signalKeyCache = new Map<string, { cachedAt: number; promise: Promise<SignalSets> }>();
  const snapshotCache = new Map<string, { cachedAt: number; promise: Promise<any>; settled: boolean }>();
  // The cached value is the PROMISE, so concurrent callers (page render plus its
  // snapshot.json fetch) share one fan-out of reads instead of racing. `cachedAt` is
  // stamped when the fetch SETTLES, not when it starts: stamping it up front
  // sweeps a load slower than the TTL while it is still in flight, and a second
  // full fan-out then starts on exactly the loads the cache exists for. An
  // unsettled entry is still swept at the much higher in-flight ceiling, so a
  // fan-out that never settles cannot own its key forever.
  function memoizeFetch<T>(key: string, refresh: boolean, factory: () => Promise<T>): Promise<T> {
    const nowMs = nowImpl();
    for (const [cachedKey, entry] of snapshotCache.entries()) {
      const maxAgeMs = entry.settled ? snapshotCacheTtlMs : snapshotInflightCeilingMs;
      if ((nowMs - entry.cachedAt) > maxAgeMs) {
        snapshotCache.delete(cachedKey);
      }
    }
    const cached = refresh ? undefined : snapshotCache.get(key);
    if (cached) {
      return cached.promise;
    }
    const promise = (async () => factory())();
    const entry = { cachedAt: nowMs, promise, settled: false };
    snapshotCache.set(key, entry);
    promise.then(
      () => {
        entry.cachedAt = nowImpl();
        entry.settled = true;
      },
      // Never cache a failure: drop the entry so the next request retries live.
      () => {
        if (snapshotCache.get(key) === entry) {
          snapshotCache.delete(key);
        }
      },
    );
    return promise;
  }
  return {
    async loadSnapshot(target: unknown, options: SnapshotOptions = {}) {
      const normalizedTarget = normalizeInspectionTarget(target);
      const { refresh = false, ...inspectOptions } = options;
      const load = () => inspectRunImpl({ ...inspectOptions, ...normalizedTarget });
      if (!(snapshotCacheTtlMs > 0)) {
        return load();
      }
      return memoizeFetch(snapshotCacheKey(normalizedTarget, inspectOptions), refresh, load);
    },
    // Round metrics only: what the deferred /round-metrics.html fragment renders.
    // Cached apart from the snapshot so reopening a PR inside the TTL is free.
    async loadLoopIterations(target: unknown, options: SnapshotOptions = {}) {
      const normalizedTarget = normalizeInspectionTarget(target);
      const { refresh = false, includeLoopIterations: _unused, ...inspectOptions } = options;
      const load = () => inspectRunLoopIterationsImpl({ ...inspectOptions, ...normalizedTarget });
      if (!(snapshotCacheTtlMs > 0)) {
        return load();
      }
      return memoizeFetch(`loopIterations:${snapshotCacheKey(normalizedTarget, inspectOptions)}`, refresh, load);
    },
    async listAssignedPullRequests(options: ListOptions = {}): Promise<InboxEntry[]> {
      const {
        repo,
        limit = DEFAULT_INBOX_PAGE_SIZE,
        updatedWithinDays = DEFAULT_INBOX_UPDATED_WITHIN_DAYS,
        state = DEFAULT_INBOX_PR_STATE,
        mode = DEFAULT_INBOX_MODE,
        env = process.env,
      } = options;
      const repoSlug = typeof repo === "string" ? repo.trim() : "";
      if (repoSlug.length > 0) {
        try {
          parseRepoSlugParts(repoSlug, { errorMessage: "repo must match <owner/name>" });
        } catch (error) {
          throw malformedTargetError(error instanceof Error ? error.message : String(error));
        }
      }
      const normalizedLimit = parseResultLimit(limit);
      const normalizedUpdatedWithinDays = parseUpdatedWithinDays(updatedWithinDays);
      const normalizedState = parseFilter(state, "state", INBOX_STATE_FILTER_VALUES, DEFAULT_INBOX_PR_STATE);
      const normalizedMode = parseFilter(mode, "mode", INBOX_MODE_FILTER_VALUES, DEFAULT_INBOX_MODE);
      const nowMs = nowImpl();
      for (const [key, entry] of assignedPrListCache.entries()) {
        if ((nowMs - entry.cachedAt) > ASSIGNED_PR_LIST_CACHE_TTL_MS) {
          assignedPrListCache.delete(key);
        }
      }
      // Same sweep for the signal cache: its key space is the full filter
      // permutation, so a long-lived viewer browsing many repo scopes would
      // otherwise accumulate entries for the process lifetime.
      for (const [key, entry] of signalKeyCache.entries()) {
        if ((nowMs - entry.cachedAt) > SIGNAL_KEY_CACHE_TTL_MS) {
          signalKeyCache.delete(key);
        }
      }
      const cacheKey = `${repoSlug.length > 0 ? repoSlug.toLowerCase() : "all-repos"}::${normalizedMode}::${normalizedState}::${normalizedLimit}::${normalizedUpdatedWithinDays ?? "all"}`;
      const cached = assignedPrListCache.get(cacheKey);
      if (cached && (nowMs - cached.cachedAt) <= ASSIGNED_PR_LIST_CACHE_TTL_MS) {
        return cached.payload.map((entry) => ({ ...entry, target: { ...entry.target } }));
      }
      const search = (overrides: Partial<SearchQuery> = {}) => searchImpl(buildPrSearch({
        repoSlug,
        mode: normalizedMode,
        state: normalizedState,
        updatedWithinDays: normalizedUpdatedWithinDays === null ? null : normalizedUpdatedWithinDays,
        limit: normalizedLimit,
        nowMs,
        ...overrides,
      }), { env });
      // The 4 signal queries only tint the inbox dots and change far more slowly
      // than the list itself, so they get their own long TTL: a list refresh
      // costs 1 search call, not 5. Every search spends the small search quota of GitHub.
      // The cached value is the in-flight PROMISE, so a page render overlapping
      // an auto-reload tick joins the same 4 searches instead of firing 8.
      const listPromise = search();
      const signalCached = signalKeyCache.get(cacheKey);
      let signalsPromise: Promise<SignalSets>;
      if (signalCached) {
        signalsPromise = signalCached.promise;
      } else {
        signalsPromise = Promise.all([
          search({ review: "changes_requested" }),
          search({ checks: "failure" }),
          search({ checks: "pending" }),
          search({ review: "approved" }),
        ]).then(([changesRequested, failingChecks, pendingChecks, approved]) => ({
          attention: new Set([
            ...createEntryKeySet(changesRequested, toRepoSlug),
            ...createEntryKeySet(failingChecks, toRepoSlug),
          ]),
          pending: createEntryKeySet(pendingChecks, toRepoSlug),
          ready: createEntryKeySet(approved, toRepoSlug),
        } satisfies SignalSets));
        const signalEntry = { cachedAt: nowMs, promise: signalsPromise };
        signalKeyCache.set(cacheKey, signalEntry);
        // Stamped when the fan-out SETTLES, the same rule memoizeFetch uses:
        // stamping only at start expires a load slower than the TTL against the
        // moment it began, so the entry it produced is already half spent.
        signalsPromise.then(() => {
          signalEntry.cachedAt = nowImpl();
        }, () => {});
        signalsPromise.catch(() => {
          if (signalKeyCache.get(cacheKey) === signalEntry) {
            signalKeyCache.delete(cacheKey);
          }
        });
      }
      const [payload, signalSets] = await Promise.all([listPromise, signalsPromise]);
      if (!Array.isArray(payload)) {
        return [];
      }
      const attentionKeys = signalSets.attention;
      const pendingKeys = signalSets.pending;
      const readyKeys = signalSets.ready;
      const normalized: InboxEntry[] = [];
      for (const item of payload as any[]) {
        const itemRepo = toRepoSlug(item?.repository);
        if (itemRepo === null) {
          continue;
        }
        try {
          const target = normalizeInspectionTarget({ repo: itemRepo, pr: item?.number });
          const entryKey = renderSearchEntryKey(target.repo, target.pr);
          normalized.push({
            target,
            title: typeof item?.title === "string" && item.title.trim().length > 0
              ? item.title.trim()
              : null,
            updatedAt: typeof item?.updatedAt === "string" && item.updatedAt.trim().length > 0
              ? item.updatedAt.trim()
              : null,
            signal: inboxSignalFromListFacts({
              state: normalizeSearchState(item?.state),
              isDraft: item?.isDraft === true,
              attention: attentionKeys.has(entryKey),
              pending: pendingKeys.has(entryKey),
              ready: readyKeys.has(entryKey),
            }),
          });
        } catch {
          continue;
        }
      }
      assignedPrListCache.set(cacheKey, {
        cachedAt: nowMs,
        payload: normalized.map((entry) => ({ ...entry, target: { ...entry.target } })),
      });
      return normalized;
    },
  };
}
