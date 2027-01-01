import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { deriveInboxSignal, renderTargetKey } from "./rendering.mts";
import type { HandoffEnvelope } from "./handoff-envelope-renderer.mts";
import type { InboxSignal, ViewerTarget } from "./shared.mts";
import type { ViewerAdapter, ViewerServerDeps } from "./server.mts";
import { detectRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { buildDevLoopHandoffEnvelope } from "@dev-loops/core/loop/handoff-envelope";
import { runContextEnv } from "@dev-loops/core/loop/run-context";
import { resolveRepoRoot } from "../_repo-root-resolver.mts";

const execFile = promisify(execFileCallback);

export type ExecFileImpl = (file: string, args: string[], options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr?: string }>;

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

type SnapshotLoaderDeps = Required<Pick<ViewerServerDeps, "runResolverForTargetImpl" | "loadDevLoopConfigImpl" | "logErrorImpl">>
  & { adapter: ViewerAdapter };

// One loader per server: the caches live as long as the server does.
export function createSnapshotLoader({ adapter, runResolverForTargetImpl, loadDevLoopConfigImpl, logErrorImpl }: SnapshotLoaderDeps) {
  const cachedInboxSignals = new Map<string, InboxSignal>();
  const CACHED_INBOX_SIGNALS_MAX = 200;
  // The handoff envelope needs a full resolver spawn (tens of seconds), so the
  // page render never waits on it: it renders whatever is already cached, and
  // the resolve happens only when the operator opens the handoff tab and the
  // client fetches `/handoff-envelope.html`. `/handoff-envelope.json` still
  // resolves synchronously for callers that want the envelope itself.
  const handoffEnvelopeCache = new Map<string, { cachedAt: number; envelope: HandoffEnvelope | null }>();
  const HANDOFF_ENVELOPE_CACHE_TTL_MS = 5 * 60 * 1000;
  function setCachedInboxSignal(key: string, value: InboxSignal) {
    if (cachedInboxSignals.size >= CACHED_INBOX_SIGNALS_MAX) {
      cachedInboxSignals.delete(cachedInboxSignals.keys().next().value!);
    }
    cachedInboxSignals.set(key, value);
  }

  // Also records the signal of a loaded snapshot for the inbox list.
  async function loadSnapshot(target: ViewerTarget, options: Parameters<ViewerAdapter["loadSnapshot"]>[1]) {
    const snapshot = await adapter.loadSnapshot(target, options);
    if (snapshot !== null && snapshot !== undefined) {
      setCachedInboxSignal(renderTargetKey(target), deriveInboxSignal(snapshot));
    }
    return snapshot;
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
      const { config: devLoopConfig, errors: configErrors } = await loadDevLoopConfigImpl({ repoRoot: resolveRepoRoot(process.cwd()) });
      // Report read: the read-only viewer shows no handoff envelope from broken settings.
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

  return {
    loadSnapshot,
    readCachedInboxSignal: (target: ViewerTarget) => cachedInboxSignals.get(renderTargetKey(target)),
    // Never resolves: the page render shows what is cached.
    peekHandoffEnvelope: (target: ViewerTarget) => readCachedHandoffEnvelope(target)?.envelope ?? null,
    async resolveHandoffEnvelope(target: ViewerTarget) {
      const cached = readCachedHandoffEnvelope(target);
      return cached ? cached.envelope : warmHandoffEnvelope(target);
    },
  };
}
