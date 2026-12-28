#!/usr/bin/env node
// Reconcile board Status columns from live GitHub state. For each queue
// item it derives the target column from live facts (merged PR / closed issue →
// Done) and moves ONLY the items whose derived column differs from their current
// Status. A card in In Progress whose linked open PR has no live, non-stale claim
// in the runner-coordination store moves to Next Up; reconcile never moves a card
// into In Progress. An open card with no Status moves to the park column
// (queue.nonSuccessStatus, default Backlog); a closed or merged card with no
// Status moves to Done. Other cards are left untouched. A per-item fact gap is
// reported as { number, ok: false, error }. Idempotent: a second run over a
// converged board performs no moves.
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { main as listQueueItems } from "./list-queue-items.mts";
import { main as moveQueueItem } from "./move-queue-item.mts";
import { detectLinkedIssuePrs } from "@dev-loops/core/github/issue-ops";
import { loadRunnerCoordinationState } from "../loop/_pr-runner-coordination.mts";
import { describeRunnerLiveness, resolveStaleRunnerMaxAgeMs } from "../loop/_stale-runner-detection.mts";
import { planReconcile, loadStateColumnMap, nonSuccessBoardColumn, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { classifyQueueExitCode, validateProjectsRepo, resolveBoardProject, resolveProjectItem, extractStatus, openBoard, resolveBoardColumnNames } from "@dev-loops/core/projects/projects-access";
import { applyDevloopsBoard, readDevloopsSettings, resolveProjectSelector, parseItemRef } from "@dev-loops/core/projects/resolve-project";

const USAGE = `Usage: dev-loops queue reconcile --repo <owner/name> [--project <number|id|board-uri>]
       (dev-loops project reconcile … is a back-compat alias)

Reconcile board Status columns from live GitHub state. Derives each item's
target column from live GitHub facts (merged PR or closed issue → Done) and moves
ONLY the items whose derived column differs from their current Status. A card in
In Progress moves to Next Up when its linked open PR (the item itself for a PR
item, the linked open PR for an issue item) has no live, non-stale claim in the
runner-coordination store. Reconcile never moves a card into In Progress. Cards
with no linked open PR and cards outside In Progress stay where they are, except
a card with no Status: an open card moves to the park column (queue.nonSuccessStatus,
default Backlog) and a closed or merged card moves to Done. Reconcile re-reads that
card's Status right before the move and skips it when a Status is now set.
Idempotent: a second run over a converged board performs no moves. Best-effort:
a per-item failure or fact gap (no item state, an issue missing from the linked-PR
result, an unreadable claim record) is reported in reconciled with ok: false and
does not fail the run.

Options:
  --repo <owner/name>     Required. Repository to scope the project search.
  --project <number|id|board-uri>
                          Project number (integer), node ID, or board URI. When
                          omitted, resolved from .devloops tracker.board number /
                          title. With no board configured, returns an empty result.
  --help, -h              Show this help.

Output (stdout):
  JSON: { ok: true, moved, unchanged, reconciled: [{ number, from, to, ok, error? } | { number, ok: false, error }, ...] }

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success (reconcile is best-effort; per-item failures do not fail the run)
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter
  3 — project, field, or column not found
`.trim();

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE, code: "INVALID_ARGS" });
  const args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unexpected argument: ${token.value}`);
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
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw parseError(`Unknown flag: ${token.rawName}`);
      }
    }
  }
  return args;
}

async function readLiveClaim(repo, pr, cwd, env) {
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
export async function gatherLiveFacts(items, repo, { env, runChild, doneColumn, inProgressColumn, cwd = process.cwd() } = {}) {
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

  const isOpenIssue = (item) => item.prNumber == null && String(item.contentState ?? "").toUpperCase() === "OPEN";
  const openIssues = eligible.filter(isOpenIssue).map((item) => item.issueNumber);
  const linked = openIssues.length > 0
    ? await detectLinkedIssuePrs({ repo, issues: openIssues }, { env, runChild })
    : new Map();

  // Only an In Progress card consults the claim record; any other card cannot be
  // moved by it, so an unreadable record there is neither read nor a gap.
  const claimFacts = async (pr, item) => {
    // An unread claim leaves `liveClaim` undefined so planReconcile cannot move the card.
    if (inProgressColumn == null || item.status !== inProgressColumn) return {};
    // Local claim records cover only this repo; another repo's card is not read.
    // An item without a parseable github.com url is not read (fail-closed): its repo is unknown.
    const itemRepo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//iu.exec(item.url ?? "")?.[1];
    if (!itemRepo || itemRepo.toLowerCase() !== String(repo).toLowerCase()) return {};
    try {
      return { liveClaim: await readLiveClaim(repo, pr, cwd, env), claimPr: pr };
    } catch (err) {
      return { gap: `claim record unreadable for PR ${pr}: ${err?.message ?? err}` };
    }
  };

  return new Map(await Promise.all(eligible.map(async (item) => {
    const state = String(item.contentState ?? "").toUpperCase();
    const base = { itemKind: item.prNumber != null ? "pr" : "issue", issueState: null, prState: null };
    if (!state) return [item.itemId, { ...base, gap: "item state missing from the board listing" }];
    if (item.prNumber != null) {
      const facts = { ...base, prState: state };
      return [item.itemId, state === "OPEN" ? { ...facts, ...await claimFacts(item.prNumber, item) } : facts];
    }
    if (state === "CLOSED") return [item.itemId, { ...base, issueState: "CLOSED" }];
    const facts = { ...base, issueState: "OPEN" };
    if (!isOpenIssue(item)) return [item.itemId, facts];
    if (!linked.has(item.issueNumber)) return [item.itemId, { ...facts, gap: "issue missing from the linked-PR result" }];
    const pr = linked.get(item.issueNumber);
    return [item.itemId, pr == null ? facts : { ...facts, prState: "OPEN", ...await claimFacts(pr, item) }];
  })));
}

// Current Status of one card by node id, never from the lagging board listing.
async function defaultReadStatus(args, itemId, { env }) {
  const repo = validateProjectsRepo(args.repo);
  const client = await openBoard({ env });
  const project = await resolveBoardProject({ owner: repo.split("/")[0], selector: resolveProjectSelector(args), client });
  const match = await resolveProjectItem({ projectId: project.id, projectTitle: project.title, repo, itemRef: parseItemRef(itemId), client });
  return extractStatus(match);
}

async function main(args, { env = process.env, runChild, cwd = process.cwd(), listItems, gatherFacts, moveItem, readStatus, skipTerminalColumn = false } = {}) {
  validateProjectsRepo(args.repo);
  if (args.project === undefined) {
    const config = readDevloopsSettings(cwd);
    const { tracker, error, trackerError } = config;
    const configError = error ?? trackerError;
    if (configError && args.projectTitle === undefined) {
      throw Object.assign(new Error(`config read/parse error: ${configError}`), { code: "INVALID_PROJECT" });
    }
    if (tracker?.board === undefined && args.projectTitle === undefined) {
      return { ok: true, moved: 0, unchanged: 0, reconciled: [] };
    }
    applyDevloopsBoard(args, cwd, config);
  }

  const list = await (listItems ?? ((a, o) => listQueueItems(a, o)))(
    { repo: args.repo, project: args.project, projectTitle: args.projectTitle },
    { env },
  );
  const items = list.items ?? [];

  const { columnNames: configuredNames, error: columnError } = loadStateColumnMap(cwd);
  // Unreadable settings hide renamed columns, so only the exact names count then.
  const columnNames = columnError ? configuredNames : await resolveBoardColumnNames({
    statuses: items.map((item) => item.status),
    columnNames: configuredNames,
    owner: args.repo.split("/")[0],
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
    args.repo,
    { env, runChild, doneColumn, inProgressColumn: skipTerminalColumn ? null : columnNames[LOGICAL_COLUMN.IN_PROGRESS], cwd },
  );

  const { moves, unchanged: plannedUnchanged, gaps } = planReconcile(items, factsByItemId, columnNames, nonSuccessBoardColumn(cwd));

  const move = moveItem ?? ((a, o) => moveQueueItem(a, o));
  const reconciled = gaps.map((g) => ({ ...g, ok: false }));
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
        live = await readLiveClaim(args.repo, claimPr, cwd, env);
      } catch (err) {
        reconciled.push({ number: m.number, ok: false, error: `claim record unreadable for PR ${claimPr}: ${err?.message ?? err}` });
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
        reconciled.push({ number: m.number, ok: false, error: `status re-read failed: ${err?.message ?? err}` });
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
      reconciled.push({ number: m.number, from: m.from, to: m.to, ok: false, error: err?.message ?? "move failed" });
    }
  }

  return { ok: true, moved, unchanged, reconciled };
}

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(), runChild } = {}) {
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

  try {
    const result = await main(args, { env, runChild, cwd });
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

export { main, parseCliArgs, runCli };
