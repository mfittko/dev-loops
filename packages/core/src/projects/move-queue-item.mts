import { runChild as _runChild } from "../cli/primitives.mts";
import { loadStateColumnMap, resolveColumnRef, columnWord, DEFAULT_STATE_COLUMN_NAMES, type ColumnWord } from "./board-columns.mts";
import { readDevloopsSettings, type ItemRef, type ProjectSelector } from "./resolve-project.mts";
import { resolvePriorities } from "../config/config.mts";
import { admitToNextUp, writeStatus, contentLabelNames } from "./next-up-placement.mts";
import { openBoard, validateProjectsRepo, extractStatus, resolveProjectItem, resolveBoardProject, resolveStatusColumn } from "./queue-board-access.mts";

// ── Main logic ──────────────────────────────────────────────────────────

/** One move. The command layer parses the words into `project` and `item`. */
export interface MoveQueueItemRequest {
  repo: string;
  project: ProjectSelector;
  item: ItemRef;
  toColumn: ColumnWord;
}

export interface MoveQueueItemOptions {
  env?: NodeJS.ProcessEnv;
  runChild?: typeof _runChild;
  cwd?: string | null;
  /** Move only a card that still has this Status; null means no Status. */
  expectedColumn?: string | null;
  signal?: AbortSignal;
}

// `signal` bounds the board requests and the issue reads of the caller; `runChild` serves the claim.
async function main(request: MoveQueueItemRequest, { env = process.env, runChild, cwd = null, expectedColumn, signal }: MoveQueueItemOptions = {}) {
  const child = runChild ?? _runChild;
  const repo = validateProjectsRepo(request.repo);
  const [owner] = repo.split("/");
  const { project: selector, item: itemRef } = request;
  // Without cwd, the default column names apply and no admission fact is read.
  const repoRoot = typeof cwd === "string" && cwd.length > 0 ? cwd : null;
  const { columnNames, error: columnError } = repoRoot ? loadStateColumnMap(repoRoot) : { columnNames: undefined, error: null };
  const toColumn = columnWord(request.toColumn ?? "", columnNames).trim();
  if (!toColumn) {
    throw Object.assign(new Error("--to-column is required"), { code: "INVALID_COLUMN" });
  }

  // 1. Resolve the project, its Status field and the target column
  const client = await openBoard({ env, signal });
  const project = await resolveBoardProject({ owner, selector, client });
  const { statusField, option: targetOption, columnRef } = await resolveStatusColumn({ project, column: toColumn, columnNames, client });
  // An unparseable `.devloops` hides renamed columns, so only an exact name outside the pickup column counts.
  if (columnError && (columnRef.logical === "next_up" || columnRef.name !== toColumn)) {
    throw Object.assign(
      new Error(`could not resolve the pickup column (config read/parse error: ${columnError})`),
      { code: "CONFIG_ERROR" },
    );
  }

  // 4. Find the item from the issue side or by node, never from the board
  // listing: `ProjectV2.items` can lag behind GitHub and omit new items.
  const match = await resolveProjectItem({ projectId: project.id, projectTitle: project.title, repo, itemRef, client });

  const itemId = match.id;
  const previousColumn = extractStatus(match);
  let issueNumber = null;
  let prNumber = null;
  if (match.content) {
    if (match.content.__typename === "PullRequest") {
      prNumber = match.content.number;
    } else {
      issueNumber = match.content.number;
    }
  }

  // The expected column also counts under its board spelling; unreadable settings keep only the exact name.
  const expected = expectedColumn && !columnError
    // `!`: `resolveFieldOption` answers only a field with options
    ? resolveColumnRef(expectedColumn, statusField.options!.map((o: any) => o.name), columnNames ?? DEFAULT_STATE_COLUMN_NAMES).name
    : expectedColumn;

  // A conditional move must respect a claim observed since the caller's read.
  if (previousColumn === columnRef.name || (expectedColumn !== undefined && previousColumn !== expectedColumn && previousColumn !== expected)) {
    return {
      ok: true,
      item: {
        itemId,
        issueNumber,
        prNumber,
        previousColumn,
        newColumn: previousColumn,
        unchanged: true,
      },
    };
  }

  // Every caller that routes through core, reconcile included, takes the same admission as `queue add`.
  let refinement = null;
  let priorities; // undefined without cwd: placement uses the default levels
  if (columnRef.logical === "next_up") {
    // Refuses a malformed `priorities` key before any write into the pickup column.
    if (repoRoot) priorities = resolvePriorities(readDevloopsSettings(repoRoot).priorities);
    if (issueNumber !== null) {
      const decision = await admitToNextUp({ issueNumber, repo, env, runChild: child, signal, repoRoot });
      refinement = { refined: decision.action === "enqueue" };
    }
  }

  const placement = await writeStatus({
    projectId: project.id, itemId, fieldId: statusField.id, optionId: targetOption.id, column: columnRef,
    repo, labels: contentLabelNames(match), priorities, failure: "Failed to update item field value", client,
  });

  return {
    ok: true,
    item: {
      itemId,
      issueNumber,
      prNumber,
      previousColumn,
      newColumn: columnRef.name,
      unchanged: false,
    },
    ...(refinement ? { refinement } : {}),
    ...(placement ? { placement } : {}),
  };
}

export { main };
