// The one table of logical board columns. Board setup, board state and the board commands read it.
// A name in `.devloops` `queue.statusColumns` wins over the default name.
import { readDevloopsSettings } from "./resolve-project.mts";

/** Logical board columns that `queue.statusColumns` can rename. */
export const LOGICAL_COLUMN = Object.freeze({
  NEXT_UP: "next_up",
  IN_PROGRESS: "in_progress",
  READY_FOR_REVIEW: "ready_for_review",
  DONE: "done",
});

/** Every logical column; `backlog` has no config key. */
export type BoardColumnKey = (typeof LOGICAL_COLUMN)[keyof typeof LOGICAL_COLUMN] | "backlog";

export interface BoardColumn {
  name: string;
  color: string;
  /** Names that a board can still carry for this column. */
  oldNames: readonly string[];
}

// Ready for Review is opt-in: it resolves to In Progress unless a board configures it.
export const BOARD_COLUMNS: Readonly<Record<BoardColumnKey, BoardColumn>> = Object.freeze({
  backlog: { name: "Backlog", color: "GRAY", oldNames: ["Todo", "To do", "Pending"] },
  next_up: { name: "Next Up", color: "BLUE", oldNames: ["Ready", "Next", "Up next"] },
  in_progress: { name: "In Progress", color: "YELLOW", oldNames: ["Doing", "In progress", "InProgress"] },
  ready_for_review: { name: "In Progress", color: "PURPLE", oldNames: [] },
  done: { name: "Done", color: "GREEN", oldNames: ["Complete", "Completed"] },
});

/** Default display name for each column that `queue.statusColumns` can rename. */
export const DEFAULT_STATE_COLUMN_NAMES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.values(LOGICAL_COLUMN).map((key) => [key, BOARD_COLUMNS[key].name])),
);

/** `on_hold` is a settable name without a default column. */
const SETTABLE = new Set<string>([...Object.values(LOGICAL_COLUMN), "on_hold"]);

/**
 * The column names of `.devloops` `queue.statusColumns` over the defaults. The keys are allow-listed and the
 * result has no prototype, so an untrusted key cannot reach Object.prototype. `error` is a read or parse error
 * of the file; a caller that fails closed on a renamed Next Up column MUST honor it.
 */
export function loadStateColumnMap(repoRoot: string): { columnNames: Record<string, string>; error: string | null } {
  const { settings: queue, error } = readDevloopsSettings(repoRoot);
  const columnNames: Record<string, string> = Object.assign(Object.create(null), DEFAULT_STATE_COLUMN_NAMES);
  const statusColumns = queue?.statusColumns;
  if (statusColumns && typeof statusColumns === "object") {
    for (const logical of Object.keys(statusColumns)) {
      const name = statusColumns[logical];
      if (SETTABLE.has(logical) && typeof name === "string" && name.trim().length > 0) columnNames[logical] = name.trim();
    }
  }
  return { columnNames, error: error ?? null };
}

/** A column word of a command, resolved against the options of the board. */
export interface BoardColumnRef {
  /** The option name on the board, or the word itself when the board has no matching option. */
  name: string;
  logical: BoardColumnKey | null;
}

/** A column argument of the board steps: a word as typed, or a logical column. */
export type ColumnWord = string | { logical: BoardColumnKey };

/** The word of `column`: a logical column gives its configured name, else its default name. */
export const columnWord = (column: ColumnWord, columnNames: Record<string, string> = DEFAULT_STATE_COLUMN_NAMES): string =>
  typeof column === "string" ? column : columnNames[column.logical] ?? BOARD_COLUMNS[column.logical].name;

// `ready_for_review` shares the In Progress name by default, so it never claims a word of its own.
const MATCH_ORDER: readonly BoardColumnKey[] = ["next_up", "in_progress", "done", "backlog"];

/**
 * Resolve `word` to a column of this board. A configured, default or old name of a logical column names that
 * column. A board that holds both the word and the configured name has two distinct columns, so the word
 * then names only its own. A default or old name that the settings give to another column is not an alias.
 */
export function resolveColumnRef(word: string, optionNames: readonly string[], columnNames: Record<string, string>): BoardColumnRef {
  const has = (name: string) => optionNames.includes(name);
  for (const logical of MATCH_ORDER) {
    const { name, oldNames } = BOARD_COLUMNS[logical];
    const configured = columnNames[logical] ?? name;
    // cast: columnNames holds logical column keys; an unknown key reads undefined through `?.`.
    const taken = new Set(Object.entries(columnNames)
      .filter(([key, value]) => key !== logical && value !== BOARD_COLUMNS[key as BoardColumnKey]?.name)
      .map(([, value]) => value));
    const aliases = [configured, ...[name, ...oldNames].filter((alias) => !taken.has(alias))];
    if (!aliases.includes(word)) continue;
    // Another name on a board that holds both is a distinct column.
    if (word !== configured && has(word) && has(configured)) continue;
    return { name: has(word) ? word : aliases.find(has) ?? configured, logical };
  }
  return { name: word, logical: null };
}
