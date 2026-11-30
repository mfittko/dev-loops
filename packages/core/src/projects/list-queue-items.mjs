import { runChild as _runChild } from "../cli/primitives.mjs";
import { resolveProjectSelector } from "./resolve-project.mjs";
import {
  validateProjectsRepo,
  paginateNodes,
  extractStatus,
  resolveBoardProject,
  resolveStatusColumn,
} from "./projects-access.mjs";

// ── GraphQL fragments ────────────────────────────────────────────────────

const GET_PROJECT_ITEMS = [
  "query($projectId:ID!, $after:String) {",
  "  node(id:$projectId) {",
  "    ... on ProjectV2 {",
  "      items(first:100, after:$after) {",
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
  "            __typename",
  "            ... on Issue { number title url id state }",
  "            ... on PullRequest { number title url id state }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}"
].join("\n");

// ── Paginated item listing ───────────────────────────────────────────────

function listAllItems(projectId, env, runChild) {
  return paginateNodes({
    query: GET_PROJECT_ITEMS,
    variables: { projectId },
    selectConnection: (payload) => payload?.data?.node?.items,
    env,
    runChild,
    entity: "items",
  });
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args, { env = process.env, runChild } = {}) {
  const child = runChild ?? _runChild;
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
  const project = await resolveBoardProject({ owner, selector, env, runChild: child });
  const { statusField } = await resolveStatusColumn({ project, column: args.column || null, env, runChild: child });

  // 4. List and filter items (ordered by position ascending, GraphQL default)
  const rawItems = await listAllItems(project.id, env, child);

  const results = [];
  for (const item of rawItems) {
    const content = item.content;
    if (!content) continue;

    // Determine status from field values
    const status = extractStatus(item);

    // Filter by column
    if (args.column && status !== args.column) continue;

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
