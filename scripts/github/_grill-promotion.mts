/**
 * The board step after a grill: a grill-clean issue of level P0 or P1 moves to Next Up. The caller
 * gives `addItem` and the linked-doc resolver, which live in commands that a library must not import.
 */
import type { runChild as RunChild } from "@dev-loops/core/cli/primitives";
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import { labelToLevel, resolvePriorities } from "@dev-loops/core/config";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { openBoard } from "@dev-loops/core/projects/projects-access";
import { resolveColumnRef } from "@dev-loops/core/projects/board-columns";
import { buildGrillFactsSnapshot, fetchSpecChangeFacts, interpretRefinementGrillState, GRILL_STATE } from "@dev-loops/core/loop/refinement-grill-state";
import { LOGICAL_COLUMN, loadBoardConfig, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { enqueueBoardItem, type AddBoardItem } from "../lib/enqueue-board-item.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";

interface Promotion {
  repo: string;
  issue: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: typeof RunChild;
  addItem: AddBoardItem;
  linkedDocResolver: (cwd: string) => (file: string) => boolean;
}

// Best-effort board step after a grill results comment: a grill-clean issue of level P0 or P1
// moves to Next Up (added when missing) and lands by its priority label. A card in In Progress, Done
// or On hold (`queue.statusColumns.on_hold`) stays. Returns the failure text, or null when it succeeded or had nothing to do.
export async function promoteGrillClean({ cwd: callerCwd, run: rawRun, budgetMs, ...promotion }: Promotion & { budgetMs: number }): Promise<string | null | undefined> {
  // Board config lives at the repo root, whatever subdirectory the command runs from.
  const cwd = resolveRepoRoot(callerCwd);
  if (!loadBoardConfig(cwd).enabled) return null;
  // One deadline for the whole step: every gh child gets the time left, none starts after it
  // (the same bound claimLaneOnBoard sets in resolve-dev-loop-startup.mjs).
  const deadline = Date.now() + budgetMs;
  const run: typeof RunChild = (command, args, childEnv, stdinText, opts) => {
    if (Date.now() >= deadline) throw new Error(`board deadline of ${budgetMs} ms passed`);
    // The gh backoff sleep would outlast the deadline, so refuse every retry.
    const sleep = () => Promise.reject(new Error(`gh rate limit or transport failure: the backoff retry would end after the board deadline of ${budgetMs} ms`));
    return rawRun(command, args, childEnv, stdinText, { ...opts, sleep, timeoutMs: Math.max(1, deadline - Date.now()) });
  };
  let timer;
  const expired = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`no answer within ${budgetMs} ms`), budgetMs); });
  // The same deadline for the board requests and the issue reads, which run without a child.
  const signal = AbortSignal.timeout(budgetMs);
  try {
    return await Promise.race([promoteGrillCleanSteps({ ...promotion, cwd, run }, signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function promoteGrillCleanSteps({ repo, issue, cwd, env, run, addItem, linkedDocResolver }: Promotion, signal: AbortSignal) {
  try {
    const client = await openBoard({ env, signal });
    // The wait between two retries does not end at the deadline, so the card read starts none.
    client.hook.before("request", (sent: any) => { sent.request = { ...sent.request, retries: 0 }; });
    const card = (await viewIssue({ repo, issue, fields: "labels,url" }, { env, client })).issue;
    // The number of a pull request reads that pull request.
    if (/\/pull\/\d+$/u.test(card.url)) return null;
    const labels: string[] = card.labels.map((label: { name: string }) => label.name);
    const priorities = resolvePriorities(readDevloopsSettings(cwd).priorities);
    if (!labels.some((label) => ["P0", "P1"].includes(labelToLevel(label, priorities) ?? ""))) return null;
    const facts = await fetchSpecChangeFacts({ repo, number: issue, env, signal, client });
    const grill = interpretRefinementGrillState(buildGrillFactsSnapshot({
      body: facts.body,
      comments: facts.comments,
      bodyLastEditedAt: facts.lastEditedAt,
      commentsTruncated: facts.commentsTruncated,
      resolveLinkedDoc: linkedDocResolver(cwd),
    }));
    if (grill.state !== GRILL_STATE.GRILL_CLEAN) return null;
    const { columnNames } = loadStateColumnMap(cwd);
    const nextUp = columnNames[LOGICAL_COLUMN.NEXT_UP];
    const board = await enqueueBoardItem({ repo, itemNumber: issue, column: { logical: LOGICAL_COLUMN.NEXT_UP }, cwd, env, runChild: run, signal, addItem });
    if (!board.enqueued) return board.reason;
    // QUEUE-NEXT-UP-PRIORITY-ORDER: the add and the move place the card by its priority label.
    if (board.placement?.ok === false) return board.placement.reason;
    if (board.alreadyPresent && board.status !== nextUp) {
      // An active card stays, also under an old or default name of its column: the move resolves those.
      // `!`: a present card reports its Status.
      const { logical } = resolveColumnRef(board.status!, [], columnNames);
      if (logical === LOGICAL_COLUMN.IN_PROGRESS || logical === LOGICAL_COLUMN.DONE || board.status === (columnNames.on_hold ?? "On hold")) return null;
      const moved = await syncBoardStatus(repo, cwd, issue, { logical: LOGICAL_COLUMN.NEXT_UP }, env, { runChild: run, log: () => {}, cwd, expectedColumn: board.status, signal });
      if (moved.skipped) return moved.reason;
      if (moved.result?.placement?.ok === false) return moved.result.placement.reason;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
