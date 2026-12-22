import { ghGraphql } from "../github/gh.mjs";
import { paginateNodes, extractStatus } from "./projects-access.mjs";

// QUEUE-NEXT-UP-PRIORITY-ORDER: a card that enters Next Up lands after the last
// card of the same or a higher priority label, so arrival order holds inside a priority.

const PRIORITY_LABELS = ["prio:0", "prio:1", "prio:2", "prio:3"];
const NO_PRIORITY_RANK = PRIORITY_LABELS.length;

const GET_PROJECT_ITEMS_BY_CONTENT = [
  "query($projectId:ID!, $after:String) {",
  "  node(id:$projectId) {",
  "    ... on ProjectV2 {",
  "      items(first:100, after:$after, orderBy:{field:POSITION, direction:ASC}) {",
  "        pageInfo { hasNextPage endCursor }",
  "        nodes {",
  "          id",
  "          fieldValues(first:20) {",
  "            nodes {",
  "              ... on ProjectV2ItemFieldSingleSelectValue {",
  "                field { ... on ProjectV2SingleSelectField { id name } }",
  "                name",
  "              }",
  "            }",
  "          }",
  "          content {",
  "            ... on Issue { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }",
  "            ... on PullRequest { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const UPDATE_ITEM_POSITION = [
  "mutation($projectId:ID!, $itemId:ID!, $afterId:ID) {",
  "  updateProjectV2ItemPosition(input:{projectId:$projectId, itemId:$itemId, afterId:$afterId}) {",
  "    clientMutationId",
  "  }",
  "}",
].join("\n");

/** Read every board item in position order. */
export function fetchAllItems(projectId, env, runChild) {
  return paginateNodes({
    query: GET_PROJECT_ITEMS_BY_CONTENT,
    variables: { projectId },
    selectConnection: (payload) => payload?.data?.node?.items,
    env,
    runChild,
    entity: "items",
  });
}

/** The position mutation for one item; a null `afterId` moves it to the top. */
export function positionMutation(projectId, itemId, afterId) {
  return { query: UPDATE_ITEM_POSITION, variables: afterId ? { projectId, itemId, afterId } : { projectId, itemId } };
}

/** Rank labels: prio:0 is 0 ... prio:3 is 3, no priority label is 4. The highest label wins. */
export function priorityRank(labelNames) {
  const ranks = PRIORITY_LABELS.map((name, rank) => (labelNames.includes(name) ? rank : NO_PRIORITY_RANK));
  return Math.min(...ranks, NO_PRIORITY_RANK);
}

/** Label names on a board item. */
export const contentLabelNames = (item) => (item.content?.labels?.nodes ?? []).map((l) => l?.name).filter(Boolean);

/**
 * The id of the last other same-repo `nextUpColumn` card whose rank is the same or higher
 * than `rank`, from `items` in position order; null when none exists (move to top).
 */
export function pickPlacementAnchor({ items, repo, itemId, nextUpColumn, rank }) {
  let anchor = null;
  for (const item of items) {
    if (!item || item.id === itemId || item.content?.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) continue;
    if (extractStatus(item) !== nextUpColumn) continue;
    if (priorityRank(contentLabelNames(item)) <= rank) anchor = item.id;
  }
  return anchor;
}

/**
 * Place a card that just entered `nextUpColumn`. Never throws: the Status write already stands,
 * so a read or mutation failure returns `{ ok: false, reason, recovery }`; `recovery` is an `operator:` action naming `queue reorder`, not a runnable command.
 */
export async function placeInNextUp({ projectId, itemId, repo, nextUpColumn, labels, env, runChild }) {
  try {
    const items = await fetchAllItems(projectId, env, runChild);
    const anchor = pickPlacementAnchor({ items, repo, itemId, nextUpColumn, rank: priorityRank(labels) });
    const { query, variables } = positionMutation(projectId, itemId, anchor);
    const payload = await ghGraphql(query, variables, env, runChild);
    if (!payload?.data?.updateProjectV2ItemPosition) throw new Error("the position mutation returned no result");
    return { ok: true, afterId: anchor };
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Next Up placement failed (${cause}); the Status write stands. Place the card with \`queue reorder\`.`, recovery: "operator: run queue reorder move-to-top, move-after or order to place the card in Next Up by its priority label" };
  }
}
