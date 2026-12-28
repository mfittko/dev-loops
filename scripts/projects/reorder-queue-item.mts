#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { resolveProjectSelector, applyDevloopsBoard, parseItemRef, readDevloopsSettings } from "./_resolve-project.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { fetchAllItems, positionMutation, priorityRank, contentLabelNames } from "@dev-loops/core/projects/next-up-placement";
import { resolvePriorities } from "@dev-loops/core/config";
import { repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { validateProjectsRepo, extractStatus, resolveProjectItem, resolveBoardProject, resolveStatusColumn, classifyQueueExitCode, openBoard, boardWire, writtenData } from "@dev-loops/core/projects/projects-access";

const USAGE = `Usage:
  dev-loops queue reorder --repo <owner/name> --project <number|id|board-uri> --item <number|node-id> [--after <number|node-id>]
  dev-loops queue reorder move-to-top <ref> --repo <owner/name> --project <number|id|board-uri>
  dev-loops queue reorder move-after <ref> <after-ref> --repo <owner/name> --project <number|id|board-uri>
  dev-loops queue reorder order <ref1> <ref2> ... --repo <owner/name> --project <number|id|board-uri>
  dev-loops queue reorder by-priority --repo <owner/name> [--project <number|id|board-uri>] [--dry-run]
  (dev-loops project reorder … is a back-compat alias)

Reorder GitHub Projects V2 items by board position via updateProjectV2ItemPosition.

Forms:
  (no subcommand)   Flag form. Moves --item to top, or after --after when provided.
  move-to-top <ref> Move <ref> to the first position in its current Status column.
  move-after <ref> <after-ref>
                    Move <ref> immediately after <after-ref>.
  order <ref1> ...  Set explicit ordering: ref1 first, ref2 after ref1, and so on.
  by-priority       Sort every Next Up card of --repo by QUEUE-NEXT-UP-PRIORITY-ORDER
                    (the .devloops \`priorities\` labels; the Next Up column by
                    its configured, default or old name): highest priority
                    first, ties keep their current order. Writes only when the
                    column is out of order. Takes no <ref> arguments.

A <ref> is an issue/PR number OR a project item node ID. Works for both issues and PRs.

Options:
  --repo <owner/name>                 Required. Repository to scope the project search.
  --project <number|id|board-uri>     Project number, node ID, or board URI
                                      (e.g. https://github.com/users/me/projects/3).
                                      When omitted, resolved from .devloops
                                      tracker.board number / title.
  --item <number|node-id>             Flag form: item to reorder.
  --after <number|node-id>            Flag form: position after this item. When omitted, move to top.
  --dry-run                           Print the intended GraphQL mutation(s) without executing.
  --help, -h                          Show this help.

Output (stdout):
  JSON. Move/move-to-top: { ok, item, after_ref|null, before, after }.
        order / by-priority: { ok, moves: [...], before, after }.
        dry-run: { ok, dryRun: true, mutations: [{ query, variables }], before }.

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success
  1 — usage or argument error
  2 — GitHub API error, a malformed .devloops / priorities key (by-priority), or invalid --jq filter
  3 — project, item, after-item, or (by-priority) Next Up column not found
`.trim();

const SUBCOMMANDS = new Set(["move-to-top", "move-after", "order", "by-priority"]);

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
  const args = { _positional: [] };
  let rest = argv;

  if (argv.length > 0 && SUBCOMMANDS.has(argv[0])) {
    args._subcommand = argv[0];
    rest = argv.slice(1);
  }

  const { tokens } = parseArgs({
    args: [...rest],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      item: { type: "string" },
      after: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      args._positional.push(token.value);
      continue;
    }
    if (token.kind !== "option") {
      continue;
    }
    switch (token.name) {
      case "help":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.help = true;
        break;
      case "repo":
        args.repo = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "project":
        args.project = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "item":
        args.item = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "after":
        args.after = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "dry-run":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.dryRun = true;
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw parseError(`Unknown flag: ${token.rawName}`);
      }
    }
  }
  return args;
}
function describeItem(node) {
  return {
    itemId: node.id,
    issueNumber: node.content?.__typename === "Issue" ? node.content.number : null,
    prNumber: node.content?.__typename === "PullRequest" ? node.content.number : null,
    status: extractStatus(node),
  };
}

// Build a diff-friendly snapshot of items in `repo` (optionally a single Status
// column), in board position order, from a pre-fetched item list.
function snapshotFromItems(items, repo, statusFilter) {
  return items
    .filter((it) => it.content && repoSlugEquals(it.content.repository?.nameWithOwner, repo))
    .filter((it) => (statusFilter == null ? true : extractStatus(it) === statusFilter))
    .map(describeItem);
}

async function snapshotOrder(projectId, repo, statusFilter, client) {
  const items = await fetchAllItems(client, projectId);
  return snapshotFromItems(items, repo, statusFilter);
}

// Resolve a ref (number or item node ID) from the issue side or by node, never
// from the board listing, which can lag behind GitHub and omit new items.
// Project and repo scope mismatches fail closed with ITEM_NOT_FOUND.
async function resolveRef(itemRef, { projectId, projectTitle, repo, client }) {
  return describeItem(await resolveProjectItem({ projectId, projectTitle, repo, itemRef, client }));
}

// ── Legacy flag form: --item [--after] ────────────────────────────────────

// The flag form is a move-to-top or move-after through the shared executeReorder path.
function mainFlagForm(args, ctx) {
  const refs = [parseItemRef(args.item)];
  if (args.after !== undefined) refs.push(parseItemRef(args.after, "--after"));
  return executeReorder(refs.length === 1 ? "move-to-top" : "move-after", refs, args, ctx);
}

// ── Subcommand forms: move-to-top / move-after / order ────────────────────

function requirePositionals(subcommand, positional) {
  if (subcommand === "move-to-top") {
    if (positional.length !== 1) {
      throw Object.assign(new Error("move-to-top requires exactly one <ref>"), { code: "INVALID_ARGS", usage: USAGE });
    }
  } else if (subcommand === "move-after") {
    if (positional.length !== 2) {
      throw Object.assign(new Error("move-after requires <ref> <after-ref>"), { code: "INVALID_ARGS", usage: USAGE });
    }
  } else if (subcommand === "order") {
    if (positional.length < 2) {
      throw Object.assign(new Error("order requires at least two <ref> values"), { code: "INVALID_ARGS", usage: USAGE });
    }
  } else if (subcommand === "by-priority") {
    if (positional.length > 0) {
      throw Object.assign(new Error(`by-priority takes no <ref> arguments, got: ${positional[0]}`), { code: "INVALID_ARGS", usage: USAGE });
    }
  }
}

function mainSubcommand(args, ctx) {
  const subcommand = args._subcommand;
  const positional = args._positional ?? [];
  requirePositionals(subcommand, positional);
  return executeReorder(subcommand, positional.map((p) => parseItemRef(p, "<ref>")), args, ctx);
}

async function executeReorder(subcommand, refs, args, { client, repo, project }, { describeRecovery } = {}) {
  // Resolve all referenced items up-front (fail closed before any mutation).
  // The board listing is read only for the before/after snapshot. Every
  // caller, by-priority included, resolves each ref through the per-item
  // GraphQL lookup so a card that left the column between the board scan and
  // this resolution still trips the mixed-Status-column guard below.
  const scope = { projectId: project.id, projectTitle: project.title, repo, client };
  const resolved = [];
  for (const ref of refs) resolved.push(await resolveRef(ref, scope));

  // Reordering positions within a single Status column. The before/after snapshot is scoped
  // to one column, and a cross-column move plan is misleading/invalid — so fail closed unless
  // every resolved ref shares the first ref's Status (multi-ref subcommands only).
  if (resolved.length > 1) {
    const primaryStatus = resolved[0].status ?? null;
    const offender = resolved.find((it) => (it.status ?? null) !== primaryStatus);
    if (offender) {
      throw Object.assign(
        new Error(
          `All reordered items must be in the same Status column as the first item (${primaryStatus ?? "(none)"}); ` +
            `${offender.itemId} is in ${offender.status ?? "(none)"}.`,
        ),
        { code: "INVALID_MIXED_STATUS" },
      );
    }
  }

  // Build the ordered list of position moves, each { item, afterItem|null }.
  let plan;
  if (subcommand === "move-to-top") {
    plan = [{ item: resolved[0], afterItem: null }];
  } else if (subcommand === "move-after") {
    const [item, afterItem] = resolved;
    if (item.itemId === afterItem.itemId) {
      throw Object.assign(new Error("Cannot reorder an item after itself"), { code: "INVALID_AFTER" });
    }
    plan = [{ item, afterItem }];
  } else {
    // order: ref1 to top, then each subsequent ref after its predecessor.
    plan = resolved.map((item, idx) => ({
      item,
      afterItem: idx === 0 ? null : resolved[idx - 1],
    }));
  }

  const mutations = plan.map((m) => positionMutation(project.id, m.item.itemId, m.afterItem ? m.afterItem.itemId : null));

  // Status column for the diff snapshot: use the primary moved item's status.
  const statusFilter = resolved[0].status ?? null;
  const before = await snapshotOrder(project.id, repo, statusFilter, client);

  if (args.dryRun) {
    return { ok: true, dryRun: true, mutations, before };
  }

  // NOTE: `order` applies N sequential position mutations and is NOT atomic. A
  // mid-sequence failure leaves the board partially reordered; re-running the
  // same command is idempotent and is the supported recovery path. The
  // thrown error reports how many moves were applied before failing.
  const recoveryFor = describeRecovery
    ?? (subcommand === "order"
      ? (i, total) => `order partially applied: ${i} of ${total} moves completed; re-run the same order command to recover`
      : null);
  for (let i = 0; i < mutations.length; i++) {
    const mutation = mutations[i];
    let payload;
    try {
      payload = writtenData(await boardWire.sendBoardMutation(client, mutation));
    } catch (err) {
      if (recoveryFor) {
        err.message = `${err.message} (${recoveryFor(i, mutations.length)})`;
        err.appliedMoves = i;
        err.totalMoves = mutations.length;
      }
      throw err;
    }
    if (!payload?.updateProjectV2ItemPosition) {
      const detail = recoveryFor ? ` (${recoveryFor(i, mutations.length)})` : "";
      throw Object.assign(new Error(`Failed to reorder item${detail}`), {
        code: "MUTATION_FAILED",
        ...(recoveryFor ? { appliedMoves: i, totalMoves: mutations.length } : {}),
      });
    }
  }

  const after = await snapshotOrder(project.id, repo, statusFilter, client);

  const moves = plan.map((m) => ({
    itemId: m.item.itemId,
    issueNumber: m.item.issueNumber,
    prNumber: m.item.prNumber,
    status: m.item.status,
    position: m.afterItem ? "after" : "top",
    afterId: m.afterItem ? m.afterItem.itemId : null,
  }));

  if (subcommand === "order") {
    return { ok: true, moves, before, after };
  }

  // move-to-top / move-after: single move, richer shape.
  const m = plan[0];
  return {
    ok: true,
    item: {
      itemId: m.item.itemId,
      issueNumber: m.item.issueNumber,
      prNumber: m.item.prNumber,
      status: m.item.status,
      position: m.afterItem ? "after" : "top",
    },
    after_ref: m.afterItem
      ? { itemId: m.afterItem.itemId, issueNumber: m.afterItem.issueNumber, prNumber: m.afterItem.prNumber }
      : null,
    before,
    after,
  };
}

// ── by-priority subcommand (QUEUE-NEXT-UP-PRIORITY-ORDER sort) ────────────

// Sort every Next Up card of `repo` by priority rank (stable: equal-rank cards
// keep their current relative order). Writes the whole column's position
// order only when it is actually out of order — no stored state, no partial
// min-mutation diffing (Next Up holds a handful of cards; see spec's rejected
// alternatives), so a crash or a failed write is always safely recoverable by
// re-running the same command from scratch.
// Read .devloops (priorities + the column names) BEFORE any
// board resolution: read first so a malformed file or `priorities` key fails
// CLOSED with CONFIG_ERROR (exit 2), rather than surfacing as a plain
// "--project is required" (exit 1) once the project lookup is reached.
function resolveByPriorityConfig(cwd) {
  const settings = readDevloopsSettings(cwd);
  if (settings.error) {
    throw Object.assign(
      new Error(`could not resolve .devloops (config read/parse error: ${settings.error})`),
      { code: "CONFIG_ERROR" },
    );
  }
  const priorities = resolvePriorities(settings.priorities);
  const { columnNames, error: configError } = loadStateColumnMap(cwd);
  if (configError) {
    throw Object.assign(
      new Error(`could not resolve next_up column (config read/parse error: ${configError})`),
      { code: "CONFIG_ERROR" },
    );
  }
  return { priorities, columnNames };
}

async function executeByPriority(args, ctx) {
  const { client, repo, project, priorities, columnNames } = ctx;
  // The same column that the pickup reads: a default or old name counts.
  const { columnRef } = await resolveStatusColumn({ project, column: columnNames[LOGICAL_COLUMN.NEXT_UP], columnNames, client });
  const rawItems = await fetchAllItems(client, project.id);
  const candidates = rawItems
    .filter((it) => repoSlugEquals(it.content?.repository?.nameWithOwner, repo))
    .filter((it) => extractStatus(it) === columnRef.name)
    .map((it) => ({ ...describeItem(it), rank: priorityRank(contentLabelNames(it), priorities) }));

  // Stable sort by rank only: Array#sort is a stable sort (ES2019+), so two
  // equal-rank items keep their current relative order.
  const desired = candidates
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.rank - b.item.rank || a.index - b.index)
    .map(({ item }) => item);

  const snapshot = (list) => list.map(({ itemId, issueNumber, prNumber, status }) => ({ itemId, issueNumber, prNumber, status }));
  const before = snapshot(candidates);

  // No-write short-circuit: when the column is already in the desired order,
  // skip the board write entirely (no mutation call, no second snapshot, no
  // re-resolution). --dry-run still reports the no-op outcome explicitly.
  const inOrder = candidates.every((c, i) => c.itemId === desired[i].itemId);
  if (inOrder) {
    return args.dryRun ? { ok: true, dryRun: true, mutations: [], before } : { ok: true, moves: [], before, after: before };
  }

  // Re-resolve each desired item by issue/PR NUMBER (never by node ID: node-ID
  // lookup in resolveProjectItem compares repo case-sensitively and would
  // break a differently-cased --repo, while number lookup is scoped by the
  // GraphQL query's own owner/name variables with no such comparison). This
  // also re-trips the shared mixed-Status-column guard in executeReorder when
  // a card left Next Up between this scan and the resolve.
  const refs = desired.map((item) => ({ kind: "number", value: item.issueNumber ?? item.prNumber }));
  return executeReorder("order", refs, args, { client, repo, project }, {
    describeRecovery: (i, total) => `by-priority partially applied: ${i} of ${total} moves completed; run \`queue reorder by-priority\` again to recover`,
  });
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args, { env = process.env, cwd = process.cwd() } = {}) {
  const repo = validateProjectsRepo(args.repo);
  const [owner] = repo.split("/");

  // Fail closed: the legacy flag form takes no positional arguments. A stray
  // token (e.g. `reorder 630 --item ...`) must not be silently ignored.
  if (!args._subcommand && (args._positional?.length ?? 0) > 0) {
    throw Object.assign(
      new Error(`Unexpected argument: ${args._positional[0]}`),
      { code: "INVALID_ARGS", usage: USAGE },
    );
  }

  if (args._subcommand === "by-priority") {
    requirePositionals("by-priority", args._positional ?? []);
    // Read .devloops before resolving the board (see resolveByPriorityConfig).
    const { priorities, columnNames } = resolveByPriorityConfig(cwd);
    const selector = resolveProjectSelector(args);
    const client = await openBoard({ env });
    const project = await resolveBoardProject({ owner, selector, client });
    return executeByPriority(args, { client, repo, project, priorities, columnNames });
  }

  const selector = resolveProjectSelector(args);
  const client = await openBoard({ env });
  const project = await resolveBoardProject({ owner, selector, client });

  if (args._subcommand) {
    return mainSubcommand(args, { client, repo, project });
  }
  return mainFlagForm(args, { client, repo, project });
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    stdout.write(USAGE);
    return;
  }
  const outputError = preflightFieldsSpec(args.fields, { jq: args.jq, silent: args.silent, stderr }) ?? preflightJqFilter(args.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  // Resolve the board from .devloops when --project is absent.
  applyDevloopsBoard(args, cwd);

  try {
    const result = await main(args, { env, cwd });
    process.exitCode = emitResult(result, { jq: args.jq, silent: args.silent, fields: args.fields, stdout, stderr });
  } catch (err) {
    stderr.write(JSON.stringify({ ok: false, error: err.message, code: err.code ?? "UNKNOWN" }) + "\n");
    process.exitCode = classifyQueueExitCode(err);
  }
}

if (isDirectCliRun(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(JSON.stringify({ ok: false, error: error.message, code: error.code ?? "UNKNOWN" }) + "\n");
    process.exitCode = 2;
  });
}

export { main, runCli };
