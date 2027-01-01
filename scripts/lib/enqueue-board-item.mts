/**
 * The board step shared by `pr create` (lightweight PRs), `issue create`, the grill promotion and the
 * lane claim. The caller gives the add of `queue add` as `addItem`: a library imports no command.
 */
import { loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { applyDevloopsBoard, resolveSettings } from "@dev-loops/core/projects/resolve-project";
import type { ColumnWord } from "@dev-loops/core/projects/board-columns";
import type { runChild as RunChild } from "@dev-loops/core/cli/primitives";
import { resolveRepoRoot } from "./repo-root.mts";

interface AddedItem { itemId: string; issueNumber?: number | null; prNumber?: number | null; status?: string; alreadyPresent?: boolean }
export type AddBoardItem = (
  args: { repo: string; item: number; column?: ColumnWord },
  runtime: { env?: NodeJS.ProcessEnv; runChild?: typeof RunChild; cwd: string; signal?: AbortSignal },
) => Promise<{ item: AddedItem; placement?: { ok: boolean; reason?: string } }>;

interface BoardTarget {
  repo?: string | null;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runChild?: typeof RunChild;
  addItem: AddBoardItem;
}
export type BoardResult =
  | { enqueued: false; reason: string }
  | (AddedItem & { enqueued: true; reason?: undefined; placement?: { ok: boolean; reason?: string } });

// Generic, idempotent, fail-open board add: the one guard all callers route through
// (QUEUE-BOARD-LINKED). Reuses .devloops tracker.board resolution and the idempotent add.
// An ADD only — status transitions stay orchestrator-owned per sanctioned-commands.mjs. Never
// throws: an unconfigured board, missing --repo, unparsed item number, or enqueue failure are all
// non-fatal no-ops reported in the returned shape.
export async function enqueueBoardItem({ repo, itemNumber, column, cwd: start, env, runChild, signal, addItem }: BoardTarget & { itemNumber: number | null; column?: ColumnWord; signal?: AbortSignal }): Promise<BoardResult> {
  if (!repo) return { enqueued: false, reason: "repo-not-specified" };
  if (itemNumber === null || !Number.isInteger(itemNumber) || itemNumber < 1) return { enqueued: false, reason: "item-number-not-parsed" };
  const cwd = resolveRepoRoot(start);
  // A broken file reads as no board here: each caller loads the settings first and refuses it.
  const settings = resolveSettings(cwd);
  if (!settings?.project && !settings?.title) {
    return { enqueued: false, reason: "no-board-configured" };
  }
  const { error: columnError } = loadStateColumnMap(cwd);
  if (columnError) {
    return { enqueued: false, reason: `config-error: ${columnError}` };
  }
  // `applyDevloopsBoard` adds the board selector.
  const args: Parameters<AddBoardItem>[0] & { project?: string; projectTitle?: string } = { repo, item: itemNumber, column: column ?? { logical: LOGICAL_COLUMN.IN_PROGRESS } };
  try {
    await applyDevloopsBoard(args, cwd);
    const result = await addItem(args, { env, runChild, cwd, signal });
    const { itemId, issueNumber, prNumber, status, alreadyPresent } = result.item;
    return { enqueued: true, itemId, issueNumber, prNumber, status, alreadyPresent, ...(result.placement ? { placement: result.placement } : {}) };
  } catch (err) {
    return { enqueued: false, reason: `enqueue-error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// Issue-less lightweight PRs enqueue into In Progress. Its result names `prNumber` and no `issueNumber`,
// which the readers of the lightweight-PR board note expect.
export async function enqueueIssuelessLightweightPr({ repo, prNumber, cwd, env, runChild, addItem }: BoardTarget & { prNumber: number | null }) {
  if (prNumber === null || !Number.isInteger(prNumber) || prNumber < 1) return { enqueued: false as const, reason: "pr-number-not-parsed" };
  const board = await enqueueBoardItem({ repo, itemNumber: prNumber, cwd, env, runChild, addItem });
  if (!board.enqueued && board.reason === "item-number-not-parsed") board.reason = "pr-number-not-parsed";
  if (board.enqueued) {
    const { itemId, prNumber: n, status, alreadyPresent } = board;
    return { enqueued: true as const, itemId, prNumber: n, status, alreadyPresent };
  }
  return board;
}
