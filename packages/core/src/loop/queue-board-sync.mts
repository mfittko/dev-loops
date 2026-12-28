import { main as moveQueueItemMain } from "../projects/move-queue-item.mts";
import { resolveOwner } from "../github/gh.mts";
import { discoverProjects } from "../projects/queue-board-access.mts";
import { readDevloopsSettings, boardSelector } from "../projects/resolve-project.mts";

const DEFAULT_NON_SUCCESS_COLUMN = "Backlog";

// ── Board column names ───────────────────────────────────────────────────

/** Logical board columns. Display names are config-driven (AC3). */
export const LOGICAL_COLUMN = Object.freeze({
  NEXT_UP: "next_up",
  IN_PROGRESS: "in_progress",
  READY_FOR_REVIEW: "ready_for_review",
  DONE: "done",
});

/** Allow-list of recognized logical column tokens (for config validation). */
const KNOWN_LOGICAL_COLUMNS = new Set(Object.values(LOGICAL_COLUMN));

/** Keys that must never be copied from untrusted config (prototype pollution). */
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/** Default display name for each logical column (AC1 values). */
export const DEFAULT_STATE_COLUMN_NAMES = Object.freeze({
  [LOGICAL_COLUMN.NEXT_UP]: "Next Up",
  [LOGICAL_COLUMN.IN_PROGRESS]: "In Progress",
  // Ready for Review is opt-in: it resolves to In Progress unless a board
  // configures it.
  [LOGICAL_COLUMN.READY_FOR_REVIEW]: "In Progress",
  [LOGICAL_COLUMN.DONE]: "Done",
});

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
export function deriveReconcileColumn(facts = {}) {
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
export function planReconcile(items = [], factsByItemId = new Map(), columnNames = {}, parkColumn = DEFAULT_NON_SUCCESS_COLUMN) {
  const moves = [];
  const gaps = [];
  let unchanged = 0;
  for (const item of items) {
    const facts = factsByItemId.get(item.itemId);
    // `number` is kept only for reporting; the move is applied by node id.
    const number = item.prNumber != null ? item.prNumber : item.issueNumber;
    if (facts?.gap) { gaps.push({ number, error: facts.gap }); continue; }
    let logical = facts ? deriveReconcileColumn(facts) : null;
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

export function loadBoardConfig(repoRoot) {
  const { tracker, error } = readDevloopsSettings(repoRoot);
  if (error) {
    return { enabled: false, reason: `config read/parse error: ${error}` };
  }
  // tracker.board (canonical board key) — see resolveTrackerBoard
  // in ../config/config.mjs for the equivalent resolution against the
  // validated, loaded config.
  const selector = boardSelector(tracker?.board);
  if (selector?.project) return { enabled: true, projectNumber: selector.project };
  if (selector?.title) return { enabled: true, boardTitle: selector.title };
  return { enabled: false };
}

/**
 * Load the config-driven column names from `.devloops` `queue` (AC3).
 *
 * Reads `queue.statusColumns` (logical-column → display-name overrides for
 * next_up, in_progress, ready_for_review and done), plus on_hold: the On hold
 * column's display name, which has no default. Missing config yields the
 * AC1 defaults.
 *
 * Hardened against untrusted `.devloops` input:
 *   - `statusColumns` keys are allow-listed to the known logical columns;
 *     unrecognized keys are ignored.
 *   - Dangerous keys (`__proto__`, `prototype`, `constructor`) are skipped and
 *     results are built on null-prototype objects, so a malicious config key
 *     cannot pollute Object.prototype.
 */
export function loadStateColumnMap(repoRoot) {
  const { settings: queue, error } = readDevloopsSettings(repoRoot);
  // Null-prototype objects: untrusted keys can never reach Object.prototype.
  const columnNames = Object.assign(Object.create(null), DEFAULT_STATE_COLUMN_NAMES);

  const statusColumns = queue?.statusColumns;
  if (statusColumns && typeof statusColumns === "object") {
    for (const logical of Object.keys(statusColumns)) {
      if (DANGEROUS_KEYS.has(logical)) continue;
      // Allow-list: only recognized logical columns may be renamed.
      if (!KNOWN_LOGICAL_COLUMNS.has(logical) && logical !== "on_hold") continue;
      const name = statusColumns[logical];
      if (typeof name === "string" && name.trim().length > 0) {
        columnNames[logical] = name.trim();
      }
    }
  }

  // Surface a non-ENOENT read/parse error (mirrors loadBoardConfig). Callers on
  // the fail-closed next_up pickup path MUST honor it rather than silently
  // querying the default literal column against a stale/renamed board.
  // Existing `.columnNames`-only callers ignore this field and behave unchanged.
  return { columnNames, error: error ?? null };
}

// ── Minimal project lookup (read-only, no create/repair) ────────────────

// Board-sync tolerates null project nodes (defensive against a partial page);
// the shared discovery returns raw nodes, so this caller keeps its own null
// filter at the call site rather than in the shared traversal.
async function listAllProjects(login, kind, env, runChild) {
  const projects = await discoverProjects(login, kind, env, runChild);
  return projects.filter((n) => n != null);
}

const projectNumberCache = new Map();

function projectCacheKey(repo, boardTitle) {
  return `${repo}::${boardTitle}`;
}

export async function resolveProjectNumber(repo, config, env, runChild) {
  if (config.projectNumber) return config.projectNumber;
  if (config.boardTitle) {
    const key = projectCacheKey(repo, config.boardTitle);
    const cached = projectNumberCache.get(key);
    if (cached) return cached;

    const [owner] = repo.split("/");
    const { kind } = await resolveOwner(owner, env, runChild);
    const projects = await listAllProjects(owner, kind, env, runChild);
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

// ── Public API ──────────────────────────────────────────────────────────

export async function syncBoardStatus(
  repo,
  repoRoot,
  itemNumber,
  targetColumn,
  env = process.env,
  dependencies = {},
) {
  // AC4: the not-on-board / fail-open path is a logged no-op. Default to
  // console.error so it logs in real runs; tests inject their own stub. The
  // log fires at most once per syncBoardStatus call (single catch, no internal
  // retry), so it cannot spam.
  const log = typeof dependencies.log === "function"
    ? dependencies.log
    : (msg) => console.error(msg);

  const config = loadBoardConfig(repoRoot);
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: config.reason ?? "board not configured" };
  }

  let projectNumber;
  try {
    projectNumber = await resolveProjectNumber(repo, config, env, dependencies.runChild);
  } catch (err) {
    return { ok: true, skipped: true, reason: err.message ?? "board lookup failed" };
  }
  if (!projectNumber) {
    return { ok: true, skipped: true, reason: "could not resolve board project" };
  }

  const moveItem = dependencies.moveQueueItem ?? moveQueueItemMain;
  try {
    const result = await moveItem(
      // move-queue-item validates project + item as string refs (CLI contract);
      // resolveProjectNumber yields a number and itemNumber is numeric, so
      // stringify both.
      { repo, project: String(projectNumber), item: String(itemNumber), toColumn: targetColumn },
      { env, runChild: dependencies.runChild, cwd: dependencies.cwd, expectedColumn: dependencies.expectedColumn },
    );
    return { ok: true, skipped: false, result };
  } catch (err) {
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
      log(`[board-sync] sync failed (fail-open) for item ${itemNumber} → "${targetColumn}": ${reason}`);
    }
    // A refused promotion stays non-fatal but keeps its code, so the caller can tell it from a hiccup.
    return { ok: true, skipped: true, reason, ...(err?.code === "ASSIGNED_TO_OTHER" ? { code: err.code } : {}) };
  }
}

export function nonSuccessBoardColumn(repoRoot, fallback = DEFAULT_NON_SUCCESS_COLUMN) {
  const { settings: queue } = readDevloopsSettings(repoRoot);
  const configured = queue?.nonSuccessStatus;
  return typeof configured === "string" && configured.trim().length > 0
    ? configured.trim()
    : fallback;
}
