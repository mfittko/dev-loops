import { runChild as _runChild } from "../cli/primitives.mjs";
import { runPickupRefinementGate } from "../loop/issue-refinement-artifact.mjs";
import { loadStateColumnMap, LOGICAL_COLUMN, DEFAULT_STATE_COLUMN_NAMES } from "../loop/queue-board-sync.mjs";
import { resolveProjectSelector, parseItemRef, readDevloopsSettings } from "./resolve-project.mjs";
import { resolvePriorities } from "../config/config.mjs";
import { ghGraphql } from "../github/gh.mjs";
import { assertIssuePromotable, editIssue } from "../github/issue-ops.mjs";
import { OWNERSHIP_STATE } from "../github/ownership-helpers.mjs";
import { placeInNextUp, contentLabelNames } from "./next-up-placement.mjs";
import { validateProjectsRepo, extractStatus, resolveProjectItem, resolveBoardProject, resolveStatusColumn } from "./projects-access.mjs";

// ── GraphQL fragments ────────────────────────────────────────────────────

const UPDATE_ITEM_FIELD = [
  "mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $optionId:String!) {",
  "  updateProjectV2ItemFieldValue(input:{projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:{singleSelectOptionId:$optionId}}) {",
  "    projectV2Item {",
  "      id",
  "    }",
  "  }",
  "}"
].join("\n");

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args, { env = process.env, runChild, cwd = null, expectedColumn } = {}) {
  const child = runChild ?? _runChild;
  const repo = validateProjectsRepo(args.repo);
  const [owner] = repo.split("/");
  const selector = resolveProjectSelector(args);
  const itemRef = parseItemRef(args.item);
  const toColumn = (args.toColumn ?? "").trim();
  if (!toColumn) {
    throw Object.assign(new Error("--to-column is required"), { code: "INVALID_COLUMN" });
  }

  // 1. Resolve the project, its Status field and the target column
  const project = await resolveBoardProject({ owner, selector, env, runChild: child });
  const { statusField, option: targetOption } = await resolveStatusColumn({ project, column: toColumn, env, runChild: child });

  // 4. Find the item from the issue side or by node, never from the board
  // listing: `ProjectV2.items` can lag behind GitHub and omit new items.
  const match = await resolveProjectItem({ projectId: project.id, projectTitle: project.title, repo, itemRef, env, runChild: child });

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

  // A conditional move must respect a claim observed since the caller's read.
  if (previousColumn === toColumn || (expectedColumn !== undefined && previousColumn !== expectedColumn)) {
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

  // 5b. QUEUE-ENQUEUE-REFINEMENT-GATE: moving an ISSUE into the pickup column
  // must pass the same refinement gate `queue add` applies — a guard at one
  // entry point but not its sibling is exactly the asymmetry this closes. Put
  // here (in core, not the script wrapper) so every caller routing through core
  // is covered — reconcile-queue.mjs included. reconcile-queue.mjs forwards its
  // cwd, so the gate applies to a reconcile move of an issue into the pickup
  // column. The column name is only derivable when cwd/config is supplied;
  // a caller that omits cwd never derives the column and skips the gate.
  let refinement = null;
  let pickupColumn = null;
  let priorities; // undefined without cwd: placement uses the default levels
  if (typeof cwd === "string" && cwd.length > 0) {
    const { columnNames, error: columnError } = loadStateColumnMap(cwd);
    pickupColumn = columnNames[LOGICAL_COLUMN.NEXT_UP];
    // Refuses a malformed `priorities` key before any write into the pickup column.
    if (toColumn === pickupColumn) priorities = resolvePriorities(readDevloopsSettings(cwd).priorities);
    if (issueNumber !== null && pickupColumn && toColumn === pickupColumn) {
      // Mirror queue add's fail-closed posture on a malformed `.devloops` when the
      // interactive path supplied cwd AND the target is actually the pickup
      // column: a config parse failure must never silently bypass the just-moved
      // pickup refinement gate (the exact sibling asymmetry this issue closes).
      // Scoped here (after the pickup-column guard) so an unrelated column move
      // is not over-broadened into a hard CONFIG_ERROR failure.
      if (columnError) {
        throw Object.assign(
          new Error(`could not resolve the pickup column (config read/parse error: ${columnError})`),
          { code: "CONFIG_ERROR" },
        );
      }
      const decision = await runPickupRefinementGate({ issueNumber, repo, env, runChild: child, auto: false, repoRoot: cwd });
      refinement = { refined: decision.action === "enqueue" };
      // QUEUE-NEXT-UP-OWNERSHIP: refuse another human's issue, claim an unassigned one.
      // The claim and the Status write are two calls; a crash between them is safe to re-run.
      const ownership = await assertIssuePromotable({ issueNumber, repo, env, runChild: child });
      if (ownership === OWNERSHIP_STATE.UNASSIGNED) {
        await editIssue({ repo, issue: issueNumber, addAssignees: ["@me"] }, { env, run: child });
      }
    }
  }

  // 6. Update Status via mutation
  const updatePayload = await ghGraphql(UPDATE_ITEM_FIELD, {
    projectId: project.id,
    itemId,
    fieldId: statusField.id,
    optionId: targetOption.id,
  }, env, child, { rawFields: ["optionId"] });

  const updated = updatePayload?.data?.updateProjectV2ItemFieldValue?.projectV2Item;
  if (!updated) {
    throw Object.assign(new Error("Failed to update item field value"), { code: "MUTATION_FAILED" });
  }

  // QUEUE-NEXT-UP-PRIORITY-ORDER: place the card by priority. The Status write stands on failure.
  // Placement needs no cwd: without config the default Next Up name applies. Only the gates above need cwd.
  const placementColumn = pickupColumn ?? DEFAULT_STATE_COLUMN_NAMES[LOGICAL_COLUMN.NEXT_UP];
  const placement = toColumn === placementColumn
    ? await placeInNextUp({ projectId: project.id, itemId, repo, nextUpColumn: toColumn, labels: contentLabelNames(match), priorities, env, runChild: child })
    : null;

  return {
    ok: true,
    item: {
      itemId,
      issueNumber,
      prNumber,
      previousColumn,
      newColumn: toColumn,
      unchanged: false,
    },
    ...(refinement ? { refinement } : {}),
    ...(placement ? { placement } : {}),
  };
}

export { main };
