import { resolveProjectSelector } from "./resolve-project.mts";
import { loadStateColumnMap } from "./board-columns.mts";
import {
  validateProjectsRepo,
  extractStatus,
  resolveBoardProject,
  resolveStatusColumn,
  openBoard,
  boardWire,
} from "./queue-board-access.mts";

// ── Main logic ──────────────────────────────────────────────────────────

/** The list request: the parsed flags of `queue list`. */
export interface ListQueueItemsRequest {
  repo: string;
  project?: string;
  projectTitle?: string | null;
  column?: string | null;
  summary?: boolean;
  limit?: number;
  doneLimit?: number;
}

async function main(args: ListQueueItemsRequest, { env = process.env, cwd = null }: { env?: NodeJS.ProcessEnv; cwd?: string | null } = {}) {
  const repo = validateProjectsRepo(args.repo);
  const [owner] = repo.split("/");
  const selector = resolveProjectSelector(args);

  // Mutual exclusion: --summary is the whole-board grouped view; --column/--limit
  // are flat-mode knobs. Combining them is ambiguous.
  if (args.summary && args.column) {
    throw Object.assign(
      new Error("--summary and --column are mutually exclusive (--column filters to one status; --summary groups the whole board)"),
      { code: "INVALID_ARGS" },
    );
  }
  if (args.summary && args.limit) {
    throw Object.assign(
      new Error("--summary and --limit are mutually exclusive; use --done-limit to cap the Done group (or terminal column if no Done column exists)"),
      { code: "INVALID_ARGS" },
    );
  }
  if (args.doneLimit !== undefined && !args.summary) {
    throw Object.assign(
      new Error("--done-limit only applies with --summary"),
      { code: "INVALID_ARGS" },
    );
  }

  // 1. Resolve the project, its Status field and the optional target column
  const client = await openBoard({ env });
  const project = await resolveBoardProject({ owner, selector, client });
  const settings = cwd ? loadStateColumnMap(cwd) : undefined;
  // A broken file keeps only the exact column name here: each command loads the settings first and refuses it.
  const columnNames = settings?.error ? null : settings?.columnNames;
  const { statusField, columnRef } = await resolveStatusColumn({ project, column: args.column || null, columnNames, client });

  // 4. List and filter items (ordered by position ascending, GraphQL default)
  const rawItems = await boardWire.listProjectItems(client, project.id);

  const results = [];
  for (const item of rawItems) {
    const content = item.content;
    if (!content) continue;

    // Determine status from field values
    const status = extractStatus(item);

    // Filter by column
    if (columnRef && status !== columnRef.name) continue;

    const isPr = content.__typename === "PullRequest";

    results.push({
      issueNumber: isPr ? null : content.number,
      prNumber: isPr ? content.number : null,
      title: content.title ?? null,
      contentState: content.state ?? null,
      url: content.url ?? null,
      itemId: item.id,
      contentId: content.id ?? null,
      status: status ?? null,
    });
  }

  // 5a. Summary mode: group by Status column in board option order.
  if (args.summary) {
    // Object.create(null): board option names are free text, so a column named
    // "__proto__"/"constructor" must be an own key, not touch Object.prototype.
    const groups = Object.create(null);
    for (const option of statusField.options) {
      groups[option.name] = { count: 0, items: [] };
    }
    for (const r of results) {
      // Items with null status belong to no Status option, so they are excluded here — matches --column filtering behavior.
      if (r.status === null) continue;
      const group = groups[r.status];
      if (!group) continue; // status value not among current board options
      group.count += 1;
      group.items.push(r);
    }
    if (args.doneLimit !== undefined) {
      // Cap "Done" per the issue AC; if no column is literally named "Done",
      // fall back to the last board option (conventionally the terminal column)
      // so --done-limit is honest instead of a silent no-op.
      const doneGroup = groups.Done ?? groups[statusField.options.at(-1)?.name];
      if (doneGroup) {
        doneGroup.items = doneGroup.items.slice(0, args.doneLimit);
      }
    }
    return { ok: true, groups };
  }

  // 5b. Flat mode: items are returned in position order from GraphQL. Apply limit.
  const limited = args.limit ? results.slice(0, args.limit) : results;

  return {
    ok: true,
    items: limited,
  };
}

export { main };
