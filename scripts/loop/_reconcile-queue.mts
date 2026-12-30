// The reconcile operation of `dev-loops queue reconcile`, which loop startup runs too.
// For each queue item it derives the target column from live facts (merged PR / closed issue →
// Done) and moves ONLY the items whose derived column differs from their current
// Status. A card in In Progress whose linked open PR has no live, non-stale claim
// in the runner-coordination store moves to Next Up; reconcile never moves a card
// into In Progress. An open card with no Status moves to the park column
// (queue.nonSuccessStatus, default Backlog); a closed or merged card with no
// Status moves to Done. Other cards are left untouched. A per-item fact gap is
// reported as { number, ok: false, error }. Idempotent: a second run over a
// converged board performs no moves.
import { main as listQueueItems } from "@dev-loops/core/projects/list-queue-items";
import { main as moveItemByRef } from "@dev-loops/core/projects/move-queue-item";
import type { runChild } from "@dev-loops/core/cli/primitives";
import { detectLinkedIssuePrs } from "@dev-loops/core/github/issue-ops";
import { loadRunnerCoordinationState } from "./_pr-runner-coordination.mts";
import { describeRunnerLiveness, resolveStaleRunnerMaxAgeMs } from "./_stale-runner-detection.mts";
import { planReconcile, loadStateColumnMap, nonSuccessBoardColumn, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { validateProjectsRepo, resolveBoardProject, resolveProjectItem, extractStatus, openBoard, resolveBoardColumnNames } from "@dev-loops/core/projects/projects-access";
import { applyDevloopsBoard, readDevloopsSettings, requireDevloopsSettings,resolveProjectSelector, parseItemRef } from "@dev-loops/core/projects/resolve-project";

/** A queue item of the board listing, the fields that reconcile reads. */
export interface QueueItem {
  itemId?: string | null;
  issueNumber?: number | null;
  prNumber?: number | null;
  status: string | null;
  contentState?: string | null;
  url?: string | null;
}

/** The request of reconcile; `applyDevloopsBoard` fills `project` or `projectTitle`. */
export interface ReconcileRequest {
  repo?: string | null;
  project?: string;
  projectTitle?: string;
}

type MoveRequest = ReconcileRequest & { item: string; toColumn: string };
type MoveResult = { item?: { unchanged?: boolean } } | undefined;
type Facts = { itemKind: string; issueState: string | null; prState: string | null; gap?: string; liveClaim?: boolean; claimPr?: number };
type RunOptions = { env?: NodeJS.ProcessEnv; runChild?: typeof runChild };

interface GatherOptions extends RunOptions {
  doneColumn?: string | null;
  inProgressColumn?: string | null;
  cwd?: string;
}

/** The seams of the operation; a test replaces a step. */
export interface ReconcileOptions extends RunOptions {
  cwd?: string;
  listItems?: (request: ReconcileRequest & { repo: string }, options: { env: NodeJS.ProcessEnv }) => Promise<{ items?: QueueItem[] }>;
  gatherFacts?: (items: QueueItem[], repo: string, options: GatherOptions) => Promise<Map<string, Facts>>;
  moveItem?: (request: MoveRequest, options: RunOptions & { cwd?: string; expectedColumn?: null }) => Promise<MoveResult>;
  readStatus?: (request: ReconcileRequest, itemId: string, options: RunOptions) => Promise<string | null>;
  skipTerminalColumn?: boolean;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : err);

// Parse the words into the typed request of the core move.
const moveQueueItem = async (args: MoveRequest, options: Parameters<typeof moveItemByRef>[1]) => moveItemByRef(
  { repo: validateProjectsRepo(args.repo), project: resolveProjectSelector(args), item: parseItemRef(args.item), toColumn: args.toColumn ?? "" },
  options,
);

async function readLiveClaim(repo: string, pr: number, cwd: string, env: NodeJS.ProcessEnv | undefined) {
  // cast: loadRunnerCoordinationState declares no type for repo and pr; it validates both itself.
  const { state } = await loadRunnerCoordinationState({ repo, pr, cwd } as Parameters<typeof loadRunnerCoordinationState>[0]);
  return Boolean(state?.activeRun?.runId && !describeRunnerLiveness(state, { maxAgeMs: resolveStaleRunnerMaxAgeMs({}, env) }).stale);
}

// Real live-facts gatherer. Item state comes from the board listing
// (item.contentState); open issues share one batched linked-PR query. Keyed by
// the stable item node id (item.itemId), not the bare number, so a multi-repo
// board where two items share a number cannot collide. An item without
// contentState, an issue missing from the batch result or an unreadable claim
// record records a `gap` reason that planReconcile reports. `liveClaim` is true
// when the open PR has a claim record with an active, non-stale run in the store
// under `cwd`. No per-item gh call is made.
export async function gatherLiveFacts(items: QueueItem[], repo: string, { env, runChild, doneColumn, inProgressColumn, cwd = process.cwd() }: GatherOptions = {}) {
  const eligible = items.filter((item) => {
    const number = item.prNumber != null ? item.prNumber : item.issueNumber;
    if (number == null || item.itemId == null) return false;
    // Done is terminal for reconcile; planReconcile leaves a card that has a
    // Status unchanged on a missing fact, and a card with no Status still moves to
    // the park column. At loop startup (doneColumn set) Done items are skipped. An
    // explicit `dev-loops queue reconcile` run passes no doneColumn, so Done
    // items ARE gathered, but nothing moves out of Done.
    if (doneColumn != null && item.status === doneColumn) return false;
    // A no-Status card parks only when its url names this repo: the move path
    // refuses any other card, so it would report a permanent re-read error.
    if (item.status == null) {
      const itemRepo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//iu.exec(item.url ?? "")?.[1];
      if (!itemRepo || itemRepo.toLowerCase() !== String(repo).toLowerCase()) return false;
    }
    return true;
  });

  const isOpenIssue = (item: QueueItem) => item.prNumber == null && String(item.contentState ?? "").toUpperCase() === "OPEN";
  // cast: `eligible` keeps only items with a PR number or an issue number, and isOpenIssue has no PR number.
  const openIssues = eligible.filter(isOpenIssue).map((item) => item.issueNumber as number);
  const linked = openIssues.length > 0
    ? await detectLinkedIssuePrs({ repo, issues: openIssues }, { env, runChild })
    : new Map();

  // Only an In Progress card consults the claim record; any other card cannot be
  // moved by it, so an unreadable record there is neither read nor a gap.
  const claimFacts = async (pr: number, item: QueueItem): Promise<Partial<Facts>> => {
    // An unread claim leaves `liveClaim` undefined so planReconcile cannot move the card.
    if (inProgressColumn == null || item.status !== inProgressColumn) return {};
    // Local claim records cover only this repo; another repo's card is not read.
    // An item without a parseable github.com url is not read (fail-closed): its repo is unknown.
    const itemRepo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//iu.exec(item.url ?? "")?.[1];
    if (!itemRepo || itemRepo.toLowerCase() !== String(repo).toLowerCase()) return {};
    try {
      return { liveClaim: await readLiveClaim(repo, pr, cwd, env), claimPr: pr };
    } catch (err) {
      return { gap: `claim record unreadable for PR ${pr}: ${messageOf(err)}` };
    }
  };

  const factsOf = async (item: QueueItem): Promise<Facts> => {
    const state = String(item.contentState ?? "").toUpperCase();
    const base = { itemKind: item.prNumber != null ? "pr" : "issue", issueState: null, prState: null };
    if (!state) return { ...base, gap: "item state missing from the board listing" };
    if (item.prNumber != null) {
      const facts = { ...base, prState: state };
      return state === "OPEN" ? { ...facts, ...await claimFacts(item.prNumber, item) } : facts;
    }
    if (state === "CLOSED") return { ...base, issueState: "CLOSED" };
    const facts = { ...base, issueState: "OPEN" };
    if (!isOpenIssue(item)) return facts;
    if (!linked.has(item.issueNumber)) return { ...facts, gap: "issue missing from the linked-PR result" };
    const pr = linked.get(item.issueNumber);
    return pr == null ? facts : { ...facts, prState: "OPEN", ...await claimFacts(pr, item) };
  };

  // Every eligible item has an id.
  return new Map(await Promise.all(eligible.map(async (item) => [item.itemId!, await factsOf(item)] as const)));
}

// Current Status of one card by node id, never from the lagging board listing.
async function defaultReadStatus(args: ReconcileRequest, itemId: string, { env }: RunOptions) {
  const repo = validateProjectsRepo(args.repo);
  const client = await openBoard({ env });
  const project = await resolveBoardProject({ owner: repo.split("/")[0], selector: resolveProjectSelector(args), client });
  const match = await resolveProjectItem({ projectId: project.id, projectTitle: project.title, repo, itemRef: parseItemRef(itemId), client });
  return extractStatus(match);
}

export async function main(args: ReconcileRequest, { env = process.env, runChild, cwd = process.cwd(), listItems, gatherFacts, moveItem, readStatus, skipTerminalColumn = false }: ReconcileOptions = {}) {
  validateProjectsRepo(args.repo);
  // The check above accepts only a slug.
  const repoSlug = args.repo!;
  if (args.project !== undefined) requireDevloopsSettings(cwd);
  else {
    const config = readDevloopsSettings(cwd);
    const { tracker, error, trackerError } = config;
    const configError = error ?? trackerError;
    if (configError && args.projectTitle === undefined) {
      throw Object.assign(new Error(`config read/parse error: ${configError}. Fix or remove the named settings file, then run the command again.`), { code: "INVALID_PROJECT" });
    }
    if (tracker?.board === undefined && args.projectTitle === undefined) {
      return { ok: true, moved: 0, unchanged: 0, reconciled: [] };
    }
    applyDevloopsBoard(args, cwd, config);
  }

  const list = await (listItems ?? ((a, o) => listQueueItems(a, o)))(
    { repo: repoSlug, project: args.project, projectTitle: args.projectTitle },
    { env },
  );
  const items: QueueItem[] = list.items ?? [];

  const { columnNames: configuredNames, error: columnError } = loadStateColumnMap(cwd);
  // Unreadable settings hide renamed columns, so only the exact names count then.
  const columnNames = columnError ? configuredNames : await resolveBoardColumnNames({
    statuses: items.map((item) => item.status),
    columnNames: configuredNames,
    owner: repoSlug.split("/")[0],
    selector: resolveProjectSelector(args),
    env,
  });

  // Loop startup (skipTerminalColumn: true) skips Done items for speed and reads
  // no claim, so it never moves an In Progress card to Next Up. An explicit CLI
  // run (default false) gathers Done items (nothing moves out of Done) and reads
  // claims, so only it moves an In Progress card to Next Up.
  const doneColumn = skipTerminalColumn ? columnNames[LOGICAL_COLUMN.DONE] : null;

  const factsByItemId = await (gatherFacts ?? ((its, repo, o) => gatherLiveFacts(its, repo, o)))(
    items,
    repoSlug,
    { env, runChild, doneColumn, inProgressColumn: skipTerminalColumn ? null : columnNames[LOGICAL_COLUMN.IN_PROGRESS], cwd },
  );

  // cast: planReconcile requires itemId, and each listed board item holds its node id.
  const { moves, unchanged: plannedUnchanged, gaps } = planReconcile(items as never[], factsByItemId, columnNames, nonSuccessBoardColumn(cwd));

  const move = moveItem ?? ((a, o) => moveQueueItem(a, o));
  const reconciled: { number: unknown; from?: unknown; to?: unknown; ok: boolean; error?: unknown }[] = gaps.map((g) => ({ ...g, ok: false }));
  let moved = 0;
  let unchanged = plannedUnchanged;
  for (const m of moves) {
    // A lane may claim the PR after gatherFacts ran: re-read the claim right
    // before a Next Up move and leave the card when the claim is now live.
    // A failed re-read is a fact gap, not a failed move.
    const claimPr = factsByItemId.get(m.itemId)?.claimPr;
    if (claimPr != null && m.to === columnNames[LOGICAL_COLUMN.NEXT_UP]) {
      let live;
      try {
        live = await readLiveClaim(repoSlug, claimPr, cwd, env);
      } catch (err) {
        reconciled.push({ number: m.number, ok: false, error: `claim record unreadable for PR ${claimPr}: ${messageOf(err)}` });
        continue;
      }
      if (live) { unchanged += 1; continue; }
    }
    // The board listing lags: re-read a no-Status card by node id right before its
    // move and leave it when a Status is now set (a claim or promotion just ran).
    // A failed re-read is a fact gap, not a failed move.
    if (m.from == null) {
      let current;
      try {
        current = await (readStatus ?? defaultReadStatus)(args, m.itemId, { env, runChild });
      } catch (err) {
        reconciled.push({ number: m.number, ok: false, error: `status re-read failed: ${messageOf(err)}` });
        continue;
      }
      if (current != null) { unchanged += 1; continue; }
    }
    try {
      // Move by the stable item node id (move-queue-item accepts a node id per
      // its `--item <number|node-id>` contract) so a multi-repo number collision
      // can never target the wrong item.
      const result = await move(
        { repo: args.repo, project: args.project, projectTitle: args.projectTitle, item: m.itemId, toColumn: m.to },
        { env, runChild, cwd, expectedColumn: m.from == null ? null : undefined },
      );
      if (result?.item?.unchanged) { unchanged += 1; continue; }
      reconciled.push({ number: m.number, from: m.from, to: m.to, ok: true });
      moved += 1;
    } catch (err) {
      // Best-effort: a single failed move does not abort the reconcile loop.
      reconciled.push({ number: m.number, from: m.from, to: m.to, ok: false, error: (err instanceof Error ? err.message : undefined) ?? "move failed" });
    }
  }

  return { ok: true, moved, unchanged, reconciled };
}
