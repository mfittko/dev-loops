// The dev-loops queue's view of board-access.mjs: it binds the queue field `Status`, holds the
// queue exit codes and loads the gh throttle settings. Every dev-loops source file takes board
// access from here (package path `projects/projects-access`).
import "../config/gh-settings.mjs";
import { readFieldValue, resolveFieldOption, resolveProjectItem as resolveItemWithField } from "./board-access.mjs";

export {
  validateProjectsRepo,
  paginateNodes,
  discoverProjects,
  listProjectFields,
  resolveBoardProject,
  findProject,
  assertOnlyNotFoundErrors,
  listItemsWithState,
  listItemsByPosition,
  fieldOptionMutation,
  positionMutation,
} from "./board-access.mjs";

const STATUS_FIELD_NAME = "Status";

/** Read the Status of a resolved item or a board listing node. */
export const extractStatus = (node) => readFieldValue(node, STATUS_FIELD_NAME);

/** `resolveFieldOption` for the Status field; returns `{ statusField, option }`. */
export async function resolveStatusColumn({ project, column = null, env, runChild }) {
  const { field, option } = await resolveFieldOption({ project, fieldName: STATUS_FIELD_NAME, optionName: column, env, runChild });
  return { statusField: field, option };
}

/** `resolveProjectItem` with a verified Status. */
export const resolveProjectItem = (options) => resolveItemWithField({ ...options, fieldName: STATUS_FIELD_NAME });

/**
 * Exit code for a queue script error: `INVALID_*` exits 1, `*_NOT_FOUND` exits
 * 3, MISSING_REFINEMENT_ARTIFACT and ASSIGNED_TO_OTHER exit 4, anything else
 * exits 2.
 */
export function classifyQueueExitCode(err) {
  const code = err?.code ?? "";
  if (code.startsWith("INVALID_")) return 1;
  if (code.endsWith("_NOT_FOUND")) return 3;
  if (code === "MISSING_REFINEMENT_ARTIFACT" || code === "ASSIGNED_TO_OTHER") return 4;
  return 2;
}
