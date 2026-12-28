// The dev-loops queue's view of board-access.mts: it binds the queue field `Status`, holds the
// queue exit codes and loads the gh throttle settings. Every dev-loops source file takes board
// access from here (package path `projects/projects-access`).
import "../config/gh-settings.mts";
import { readFieldValue, resolveFieldOption, resolveProjectItem as resolveItemWithField } from "./board-access.mts";
import { DEFAULT_STATE_COLUMN_NAMES, resolveColumnRef } from "./board-columns.mts";

export {
  openBoard,
  writtenData,
  validateProjectsRepo,
  resolveBoardOwner,
  discoverProjects,
  resolveBoardProject,
  findProject,
  assertOnlyNotFoundErrors,
} from "./board-access.mts";
/** The board reads and write documents of gh-wire. */
export * as boardWire from "../github/board-transport.mts";

const STATUS_FIELD_NAME = "Status";

/** Read the Status of a resolved item or a board listing node. */
export const extractStatus = (node) => readFieldValue(node, STATUS_FIELD_NAME);

/**
 * `resolveFieldOption` for the Status field. A column word can be a configured, default or old name;
 * `columnRef` is the typed column it names. Returns `{ statusField, option, columnRef }`.
 * `columnNames: null` (unreadable settings) takes the word as the exact option name.
 */
export async function resolveStatusColumn({ project, column = null, columnNames = DEFAULT_STATE_COLUMN_NAMES, client }: {
  project: any; column?: string | null; columnNames?: Readonly<Record<string, string>> | null; client: any;
}) {
  // Null only without a column word.
  let columnRef: any = null;
  const pick = column === null ? null : (names: string[]) => (columnRef = columnNames === null ? { name: column, logical: null } : resolveColumnRef(column, names, columnNames)).name;
  const { field, option } = await resolveFieldOption({ project, fieldName: STATUS_FIELD_NAME, optionName: pick, client });
  return { statusField: field, option, columnRef };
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
