// The one owner of admission to Next Up and of the Status write. The add and move commands keep only
// their own decision (add may park an unrefined issue, move may leave a card where it is).
import { PRIORITY_LEVELS, labelToLevel } from "../config/config.mts";
import { repoSlugEquals } from "../github/repo-slug.mts";
import { assertIssuePromotable, editIssue } from "../github/issue-ops.mts";
import { OWNERSHIP_STATE } from "../github/ownership-helpers.mts";
import { runPickupRefinementGate } from "../loop/pickup-refinement-gate.mts";
import type { BoardColumnRef } from "./board-columns.mts";
import {
  boardWire,
  extractStatus,
  writtenData,
} from "./queue-board-access.mts";

const { fieldOptionMutation, listProjectItemsByPosition: fetchAllItems, positionMutation, sendBoardMutation } = boardWire;

export { fetchAllItems, positionMutation };

// ── Admission ──────────────────────────────────────────────────────────────

/** The value of an admission fact that nothing read. It never admits a card. */
export const NOT_READ = "not-read";

export interface RefinementFact {
  action: string;
  reason?: string;
  missing?: string[];
}

export interface AdmissionFacts {
  refinement: RefinementFact | typeof NOT_READ;
  ownership: string | typeof NOT_READ;
}

/** Whether the issue still needs a claim before it may enter Next Up. Refuses an unread fact. */
export function decideAdmission({ refinement, ownership }: AdmissionFacts): { refinement: RefinementFact; claim: boolean } {
  if (refinement === NOT_READ || ownership === NOT_READ) {
    const fact = refinement === NOT_READ ? "refinement state" : "assignees";
    throw Object.assign(
      new Error(`Next Up admission refused: the ${fact} of the issue was not read. Run the command again from the repository checkout, so that it reads the ${fact}.`),
      { code: "ADMISSION_FACT_UNREAD" },
    );
  }
  // A parked issue is not claimed: it does not enter the pickup queue.
  return { refinement, claim: ownership === OWNERSHIP_STATE.UNASSIGNED && refinement.action !== "divert" };
}

/**
 * Admit an issue to Next Up. QUEUE-ENQUEUE-REFINEMENT-GATE runs first, then QUEUE-NEXT-UP-OWNERSHIP
 * refuses another human's issue and claims an unassigned one. Without `repoRoot` no fact is read, so the
 * card is refused. `auto` turns a missing refinement into `action: "divert"` in place of a refusal.
 * The claim and the Status write are two calls; a crash between them is safe to run again.
 */
export async function admitToNextUp({ issueNumber, repo, env, runChild, signal, repoRoot, auto = false }: {
  issueNumber: number; repo: string; env: any; runChild: any; signal?: AbortSignal; repoRoot: string | null; auto?: boolean;
}): Promise<RefinementFact> {
  const facts: AdmissionFacts = { refinement: NOT_READ, ownership: NOT_READ };
  if (repoRoot) {
    facts.refinement = await runPickupRefinementGate({ issueNumber, repo, env, signal, auto, repoRoot });
    facts.ownership = await assertIssuePromotable({ issueNumber, repo, env, signal });
  }
  const { refinement, claim } = decideAdmission(facts);
  if (claim) await editIssue({ repo, issue: issueNumber, addAssignees: ["@me"] }, { env, run: runChild });
  return refinement;
}

// ── Status write and placement ─────────────────────────────────────────────

/**
 * Set the Status of one card and, when it enters Next Up, place it by priority. A failed Status write
 * throws MUTATION_FAILED with `failure`. A failed placement does not: it is reported in the result.
 */
export async function writeStatus({ projectId, itemId, fieldId, optionId, column, repo, labels, priorities, failure, client }: {
  projectId: string; itemId: string; fieldId: string; optionId: string; column: BoardColumnRef;
  repo: string; labels: string[]; priorities: any; failure: string; client: any;
}) {
  const data = writtenData(await sendBoardMutation(client, fieldOptionMutation(projectId, itemId, fieldId, optionId)));
  if (!data?.updateProjectV2ItemFieldValue?.projectV2Item) {
    throw Object.assign(new Error(failure), { code: "MUTATION_FAILED" });
  }
  // QUEUE-NEXT-UP-PRIORITY-ORDER: place the card by priority. The Status write stands on failure.
  if (column.logical !== "next_up") return null;
  return placeInNextUp({ projectId, itemId, repo, nextUpColumn: column.name, labels, priorities, client });
}

// QUEUE-NEXT-UP-PRIORITY-ORDER: a card that enters Next Up lands after the last
// card of the same or a higher priority level, so arrival order holds inside a priority.

const NO_PRIORITY_RANK = PRIORITY_LEVELS.length;

/** Rank labels: level P0 is 0 ... P3 is 3, no priority label is 4. The highest level wins. */
export function priorityRank(labelNames: string[], priorities: any) {
  const ranks = labelNames.map((name) => {
    const level = labelToLevel(name, priorities);
    return level ? PRIORITY_LEVELS.indexOf(level) : NO_PRIORITY_RANK;
  });
  return Math.min(...ranks, NO_PRIORITY_RANK);
}

/** Label names on a board item. */
export const contentLabelNames = (item: any): string[] => (item.content?.labels?.nodes ?? []).map((l: any) => l?.name).filter(Boolean);

/**
 * The id of the last other same-repo `nextUpColumn` card whose rank is the same or higher
 * than `rank`, from `items` in position order; null when none exists (move to top).
 */
export function pickPlacementAnchor({ items, repo, itemId, nextUpColumn, rank, priorities }: {
  items: any[]; repo: string; itemId: string; nextUpColumn: string; rank: number; priorities: any;
}): string | null {
  let anchor = null;
  for (const item of items) {
    if (!item || item.id === itemId || !repoSlugEquals(item.content?.repository?.nameWithOwner, repo)) continue;
    if (extractStatus(item) !== nextUpColumn) continue;
    if (priorityRank(contentLabelNames(item), priorities) <= rank) anchor = item.id;
  }
  return anchor;
}

/**
 * Place a card that just entered `nextUpColumn`. Never throws: the Status write already stands,
 * so a read or mutation failure returns `{ ok: false, reason, recovery }`; `recovery` is an `operator:` action naming `queue reorder`, not a runnable command.
 */
export async function placeInNextUp({ projectId, itemId, repo, nextUpColumn, labels, priorities, client }: {
  projectId: string; itemId: string; repo: string; nextUpColumn: string; labels: string[]; priorities: any; client: any;
}) {
  try {
    const items = await fetchAllItems(client, projectId);
    const anchor = pickPlacementAnchor({ items, repo, itemId, nextUpColumn, rank: priorityRank(labels, priorities), priorities });
    const data = writtenData(await sendBoardMutation(client, positionMutation(projectId, itemId, anchor)));
    if (!data?.updateProjectV2ItemPosition) throw new Error("the position mutation returned no result");
    return { ok: true, afterId: anchor };
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Next Up placement failed (${cause}); the Status write stands. Place the card with \`queue reorder\`.`, recovery: "operator: run queue reorder move-to-top, move-after or order to place the card in Next Up by its priority label" };
  }
}
