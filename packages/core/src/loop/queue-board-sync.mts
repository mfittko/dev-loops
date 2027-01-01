import { main as moveQueueItemMain } from "../projects/move-queue-item.mts";
import { discoverProjects, openBoard, resolveBoardOwner } from "../projects/queue-board-access.mts";
import { readDevloopsSettings, boardSelector, parseItemRef, resolveProjectSelector } from "../projects/resolve-project.mts";
import { LOGICAL_COLUMN, DEFAULT_STATE_COLUMN_NAMES, loadStateColumnMap, type ColumnWord } from "../projects/board-columns.mts";

const DEFAULT_NON_SUCCESS_COLUMN = "Backlog";

export { LOGICAL_COLUMN, DEFAULT_STATE_COLUMN_NAMES, loadStateColumnMap };

/**
 * Derive the board's target LOGICAL column for a queue item from live GitHub
 * facts. Returns LOGICAL_COLUMN.DONE, or null when the item should be left where
 * it is. An open linked PR never derives a column: a running lane moves its own
 * card into In Progress, and planReconcile handles the idle In Progress card.
 *
 * facts: {
 *   itemKind: "issue" | "pr",
 *   issueState: "OPEN" | "CLOSED" | null,   // for issue items
 *   prState:    "OPEN" | "CLOSED" | "MERGED" | null, // item PR, or the issue's linked PR
 *   liveClaim:  boolean | undefined,  // open PR has an active, non-stale runner claim; planReconcile reads it
 *   gap:        string | undefined,   // reason a fact could not be read; planReconcile reports it and moves nothing
 * }
 */
export function deriveReconcileColumn(facts: { itemKind?: string; issueState?: string | null; prState?: string | null } = {}) {
  const { itemKind, issueState, prState } = facts;
  // Merged PR (item is a PR, or issue's linked PR merged) => Done.
  if (prState === "MERGED") return LOGICAL_COLUMN.DONE;
  if (itemKind === "issue" && issueState === "CLOSED") return LOGICAL_COLUMN.DONE;
  // Otherwise leave the item untouched (Backlog / Next Up ordering preserved).
  return null;
}

/**
 * Pure reconcile planner. Given listed board items, a map of live facts
 * keyed by the item's stable GraphQL node id (`item.itemId`), and the resolved
 * column display names, return the set of moves needed to converge the board and
 * a count of items left unchanged. Idempotent: when every item already sits in
 * its derived column, the moves array is empty.
 *
 * Keying by the stable `itemId` (not the bare issue/PR number) keeps reconcile
 * deterministic on a multi-repo GitHub Projects board, where two items can share
 * a number (repo-A PR 5 vs repo-B issue 5) — number-keying would collide and
 * make moves order-dependent.
 *
 * items: [{ itemId, issueNumber, prNumber, status, ... }]  (from list-queue-items)
 * factsByItemId: Map<itemId, factsObject>   (facts as consumed by deriveReconcileColumn)
 * columnNames: { in_progress, done, ... }   (LOGICAL_COLUMN -> display name)
 *
 * A card in the In Progress column whose open PR has no live claim
 * (`liveClaim: false`) moves to Next Up. A fact gap (`facts.gap`, a reason
 * string) is returned in `gaps` as { number, error } and is not
 * counted in `unchanged`. A card with no Status and no derived column moves to
 * `parkColumn`.
 */
export function planReconcile(items: BoardItem[] = [], factsByItemId: Map<string, ItemFacts> = new Map(), columnNames: Partial<Record<string, string>> = {}, parkColumn: string = DEFAULT_NON_SUCCESS_COLUMN) {
  const moves: { itemId: string; number: number; from: string | null; to: string }[] = [];
  const gaps: { number: number; error: string }[] = [];
  let unchanged = 0;
  for (const item of items) {
    const facts = factsByItemId.get(item.itemId);
    // `number` is kept only for reporting; the move is applied by node id.
    // A listed item holds one of the two numbers.
    const number: number = item.prNumber != null ? item.prNumber : item.issueNumber!;
    if (facts?.gap) { gaps.push({ number, error: facts.gap }); continue; }
    let logical: string | null = facts ? deriveReconcileColumn(facts) : null;
    if (logical == null && facts?.prState === "OPEN" && facts.liveClaim === false
      && item.status === columnNames[LOGICAL_COLUMN.IN_PROGRESS]) {
      logical = LOGICAL_COLUMN.NEXT_UP;
    }
    // A closed, unmerged PR card with no Status is finished work: Done, not parked.
    if (logical == null && item.status == null && facts?.itemKind === "pr" && facts.prState === "CLOSED") {
      logical = LOGICAL_COLUMN.DONE;
    }
    // Every card carries a Status: an open card with none parks in `parkColumn`.
    // A card with no facts (a draft issue, another repo) is left alone: the move path cannot resolve it.
    if (logical == null && item.status == null && facts) {
      moves.push({ itemId: item.itemId, number, from: null, to: parkColumn });
      continue;
    }
    if (logical == null) { unchanged += 1; continue; }
    const target = columnNames[logical];
    if (!target || item.status === target) { unchanged += 1; continue; }
    moves.push({ itemId: item.itemId, number, from: item.status ?? null, to: target });
  }
  return { moves, unchanged, gaps };
}

// ── Local config loader ─────────────────────────────────────────────────

interface BoardItem {
  itemId: string;
  prNumber?: number | null;
  issueNumber?: number | null;
  status?: string | null;
}

interface ItemFacts {
  gap?: string;
  itemKind?: string;
  issueState?: string | null;
  prState?: string | null;
  liveClaim?: boolean;
}

interface BoardConfig {
  enabled: boolean;
  reason?: string;
  projectNumber?: number;
  boardTitle?: string;
}

export function loadBoardConfig(repoRoot: string): BoardConfig {
  const { tracker, error } = readDevloopsSettings(repoRoot);
  if (error) {
    return { enabled: false, reason: `config read/parse error: ${error}` };
  }
  // tracker.board (canonical board key) — see resolveTrackerBoard
  // in ../config/config.mts for the equivalent resolution against the
  // validated, loaded config.
  const selector = boardSelector(tracker?.board);
  if (selector?.project) return { enabled: true, projectNumber: selector.project };
  if (selector?.title) return { enabled: true, boardTitle: selector.title };
  return { enabled: false };
}

// ── Minimal project lookup (read-only, no create/repair) ────────────────

// Board-sync tolerates null project nodes (defensive against a partial page);
// the shared discovery returns raw nodes, so this caller keeps its own null
// filter at the call site rather than in the shared traversal.
// The project nodes are parsed GraphQL JSON.
async function listAllProjects(login: string, kind: Parameters<typeof discoverProjects>[1], client: Parameters<typeof discoverProjects>[2]): Promise<any[]> {
  const projects = await discoverProjects(login, kind, client);
  return projects.filter((n: unknown) => n != null);
}

const projectNumberCache = new Map();

function projectCacheKey(repo: string, boardTitle: string) {
  return `${repo}::${boardTitle}`;
}

export async function resolveProjectNumber(repo: string, config: { projectNumber?: number; boardTitle?: string }, env?: Record<string, string | undefined>, bounds: { signal?: AbortSignal } = {}): Promise<number | null> {
  if (config.projectNumber) return config.projectNumber;
  if (config.boardTitle) {
    const key = projectCacheKey(repo, config.boardTitle);
    const cached = projectNumberCache.get(key);
    if (cached) return cached;

    const [owner] = repo.split("/");
    const client = await openBoard({ env, ...bounds });
    const { kind } = await resolveBoardOwner(owner, client);
    const projects = await listAllProjects(owner, kind, client);
    const match = projects.find((p) => p.title === config.boardTitle);
    if (!match) {
      throw Object.assign(
        new Error(`Board title "${config.boardTitle}" not found under "${owner}"`),
        { code: "BOARD_NOT_FOUND" },
      );
    }
    projectNumberCache.set(key, match.number);
    return match.number;
  }
  return null;
}

// ── Deadline of one caller ──────────────────────────────────────────────

interface SyncDependencies {
  log?: (msg: string) => void;
  moveQueueItem?: typeof moveQueueItemMain;
  runChild?: NonNullable<Parameters<typeof moveQueueItemMain>[1]>["runChild"];
  signal?: AbortSignal;
  cwd?: string;
  expectedColumn?: string;
}

const BOARD_STEP_DEADLINE_MS = 60_000;
const runnerDeadlines = new WeakMap<Function, AbortSignal>();

// A caller with its own `runChild` and no `signal` has one deadline for all its moves, from the first one.
function boardBounds({ runChild, signal }: SyncDependencies) {
  if (signal || !runChild) return { signal };
  let shared = runnerDeadlines.get(runChild);
  if (!shared) runnerDeadlines.set(runChild, (shared = AbortSignal.timeout(BOARD_STEP_DEADLINE_MS)));
  return { signal: shared };
}

// ── Public API ──────────────────────────────────────────────────────────

export async function syncBoardStatus(
  repo: string,
  repoRoot: string,
  itemNumber: number | string,
  targetColumn: ColumnWord,
  env: Record<string, string | undefined> = process.env,
  dependencies: SyncDependencies = {},
): Promise<{ ok: boolean; skipped: boolean; reason?: string; result?: Awaited<ReturnType<typeof moveQueueItemMain>>; code?: string }> {
  // AC4: the not-on-board / fail-open path is a logged no-op. Default to
  // console.error so it logs in real runs; tests inject their own stub. The
  // log fires at most once per syncBoardStatus call (single catch, no internal
  // retry), so it cannot spam.
  const log = typeof dependencies.log === "function"
    ? dependencies.log
    : (msg: string) => console.error(msg);

  const config = loadBoardConfig(repoRoot);
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: config.reason ?? "board not configured" };
  }

  const bounds = boardBounds(dependencies);
  let projectNumber;
  try {
    projectNumber = await resolveProjectNumber(repo, config, env, bounds);
  } catch (err: any) {
    return { ok: true, skipped: true, reason: err.message ?? "board lookup failed" };
  }
  if (!projectNumber) {
    return { ok: true, skipped: true, reason: "could not resolve board project" };
  }

  const moveItem = dependencies.moveQueueItem ?? moveQueueItemMain;
  try {
    const result = await moveItem(
      // A malformed project number or item refuses here, inside the fail-open block.
      { repo, project: resolveProjectSelector({ project: String(projectNumber) }), item: parseItemRef(String(itemNumber)), toColumn: targetColumn },
      { env, runChild: dependencies.runChild, cwd: dependencies.cwd, expectedColumn: dependencies.expectedColumn, ...bounds },
    );
    return { ok: true, skipped: false, result };
  } catch (err: any) {
    // Fail-open: a board hiccup (rate limit, missing column, item not on board)
    // must never break the loop.
    const reason = err?.message ?? "board sync failed";
    // AC4: the explicit "item not on board" case is a clean, logged no-op.
    // Other fail-open failures (rate limit, missing column, etc.) get a
    // distinct, distinguishable message so they are not conflated with AC4.
    const notOnBoard = err?.code === "ITEM_NOT_FOUND" || err?.code === "ITEM_NOT_ON_BOARD";
    if (notOnBoard) {
      log(`[board-sync] no-op: item ${itemNumber} is not on the board (${reason})`);
    } else {
      log(`[board-sync] sync failed (fail-open) for item ${itemNumber} → ${JSON.stringify(targetColumn)}: ${reason}`);
    }
    // A refused promotion stays non-fatal but keeps its code, so the caller can tell it from a hiccup.
    return { ok: true, skipped: true, reason, ...(err?.code === "ASSIGNED_TO_OTHER" ? { code: err.code } : {}) };
  }
}

// A broken file gives the fallback here: each caller loads the settings first and refuses it.
export function nonSuccessBoardColumn(repoRoot: string, fallback: string = DEFAULT_NON_SUCCESS_COLUMN): string {
  const { settings: queue } = readDevloopsSettings(repoRoot);
  const configured = queue?.nonSuccessStatus;
  return typeof configured === "string" && configured.trim().length > 0
    ? configured.trim()
    : fallback;
}
