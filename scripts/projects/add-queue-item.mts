#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { runChild as _runChild, parseCommandArgs } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { resolveProjectSelector, applyDevloopsBoard } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadStateColumnMap, LOGICAL_COLUMN, nonSuccessBoardColumn } from "@dev-loops/core/loop/queue-board-sync";
import { admitToNextUp, writeStatus, contentLabelNames } from "@dev-loops/core/projects/next-up-placement";
import { resolveColumnRef, columnWord, type ColumnWord } from "@dev-loops/core/projects/board-columns";
import { resolvePriorities } from "@dev-loops/core/config";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import {
  validateProjectsRepo,
  extractStatus,
  assertOnlyNotFoundErrors,
  resolveProjectItem,
  resolveBoardProject,
  resolveStatusColumn,
  classifyQueueExitCode,
  openBoard,
  boardWire,
  writtenData,
} from "@dev-loops/core/projects/projects-access";

interface AddOptions extends OutputOptions {
  repo?: string;
  project?: string;
  projectTitle?: string;
  item?: number;
  column?: ColumnWord;
  status?: string;
  nextUp?: boolean;
  auto?: boolean;
}

interface Seams {
  cwd?: string;
  runChild?: typeof _runChild;
}

const USAGE = `Usage: dev-loops queue add --repo <owner/name> [--project <number|id>] --item <number>
       dev-loops project add … (back-compat alias for "queue add")

Add an existing issue or PR to a GitHub Projects V2 board.

Options:
  --repo <owner/name>         Required. Repository containing the issue/PR.
  --project <number|id>       Project number (integer) or node ID. When omitted,
                              resolved from the .devloops tracker.board
                              number / title.
  --item <number>             Required. Issue or PR number to add.
  --column <name>             Initial Status column (default: "Backlog"). Takes the
                              configured, default or old name of a column; each name of
                              Next Up has the same checks.
  --status <name>             Back-compat alias for --column.
  --next-up                   Land the item directly in the configured next_up
                              column (the normative pickup queue; "Next Up" by
                              default, honors queue.statusColumns.next_up). Sugar
                              for --column <that column>; cannot be combined with
                              a conflicting --column/--status.
  --auto                      Headless mode. When an issue targets the pickup
                              (next_up) column without the full refinement
                              matrix (Acceptance criteria checklist + DoD
                              checklist + explicit Non-goals, or a linked
                              refinement doc), or whose spec changed after its
                              latest grill (spec_changed_since_grill), divert it to the
                              non-pickup park column instead of failing. Without --auto,
                              the same case throws
                              MISSING_REFINEMENT_ARTIFACT.
  --help, -h                  Show this help.

Output (stdout):
  JSON: { ok: true, item: { itemId, issueNumber, prNumber, status, alreadyPresent },
          refinement? }
  When already present in a DIFFERENT column than requested, item also carries
  { moved: false, currentColumn, requestedColumn } — the add stays an idempotent
  no-op (use "queue move" to relocate), but signals the ignored column request.
  A present card with no Status gets the requested Status and reports
  alreadyPresent: true; a present card with a Status is never moved.
  placement (present only when the Status was written into the pickup column):
    { ok: true, afterId } once placed by priority label (level P0 first, then P1 to P3,
    then none; labels from the .devloops priorities key; arrival order inside a priority), or { ok: false, reason, recovery } when the board read
    or position write failed. The Status write stands on failure; run "queue reorder".
  refinement (present only when the pickup-column gate ran): either
    { refined: true } or, on a headless --auto divert,
    { refined: false, diverted: true, requestedColumn, parkedColumn, reason, missing }.

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success (or no-op when already present with a Status)
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, column, or issue/PR not found
  4 — issue targets the pickup column without a refinement artifact, or whose
      spec changed after its latest grill (spec_changed_since_grill)
      (MISSING_REFINEMENT_ARTIFACT; interactive only, --auto diverts instead),
      or is assigned to another human (ASSIGNED_TO_OTHER; also under --auto)
`.trim();

// `--status` is the back-compat alias for --column. It stays separate so that a conflicting
// `--column X --status Y` is refused and not resolved by argv order.
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  project: { type: "string" },
  item: { type: "string" },
  column: { type: "string" },
  status: { type: "string" },
  "next-up": { type: "boolean", inline: "refuse" },
  auto: { type: "boolean", inline: "refuse" },
};

function parseCliArgs(argv: readonly string[]): AddOptions {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
  const { item, ...args } = parseCommandArgs<Omit<AddOptions, "item"> & { item?: string }>(argv, OPTIONS, parseError);
  if (args.help || item === undefined) return args;
  const value = Number(item);
  if (!Number.isInteger(value) || value < 1) {
    throw Object.assign(new Error(`--item must be a positive integer, got "${item}"`), { code: "INVALID_ITEM" });
  }
  return { ...args, item: value };
}

// ── Main logic ──────────────────────────────────────────────────────────

// `signal` bounds the board requests and the issue reads of the caller; `runChild` serves the claim.
async function main(args: AddOptions, { env = process.env, runChild, cwd = process.cwd(), signal }: any = {}) {
  const child = runChild ?? _runChild;
  const repo = validateProjectsRepo(args.repo);
  const [owner, repoName] = repo.split("/");
  const selector = resolveProjectSelector(args);
  const itemNumber = args.item;
  if (itemNumber === undefined || !Number.isInteger(itemNumber) || itemNumber < 1) {
    throw Object.assign(new Error("--item is required and must be a positive integer"), { code: "INVALID_ITEM" });
  }
  const { columnNames, error: configError } = loadStateColumnMap(cwd);
  const column = args.column == null ? args.column : columnWord(args.column, columnNames);
  if (column != null && args.status != null && column.trim() !== args.status.trim()) {
    throw Object.assign(
      new Error(`Conflicting --column ("${column}") and --status ("${args.status}") — pass only one (prefer --column).`),
      { code: "INVALID_ARGS", usage: USAGE },
    );
  }
  // --next-up is sugar for --column <resolved next_up display name> (the
  // normative pickup queue), resolved through the SAME statusColumns
  // mapping board-sync uses so a renamed Next Up column agrees with
  // an explicit --column of the same configured name.
  const nextUpColumn = columnNames[LOGICAL_COLUMN.NEXT_UP];
  const explicitColumn = column ?? args.status ?? null;
  // Fail CLOSED on a malformed `.devloops` for the pickup column: the default priority labels could
  // misplace the card. An unparseable file hides a renamed pickup column, so this covers only
  // --next-up and the default name "Next Up". It runs before the flag comparison below, which would
  // otherwise report that fallback name as a conflict.
  const unresolved = () => Object.assign(
    new Error(`could not resolve next_up column (config read/parse error: ${configError})`),
    { code: "CONFIG_ERROR" },
  );
  if (configError && (args.nextUp || explicitColumn?.trim() === nextUpColumn)) throw unresolved();
  if (args.nextUp && explicitColumn != null && explicitColumn.trim() !== nextUpColumn) {
    throw Object.assign(
      new Error(`Conflicting --next-up and --column/--status ("${explicitColumn}") — pass only one.`),
      { code: "INVALID_ARGS", usage: USAGE },
    );
  }
  const targetStatus = (args.nextUp ? nextUpColumn : (explicitColumn ?? "Backlog")).trim();
  if (!targetStatus) {
    throw Object.assign(new Error("--column must not be empty"), { code: "INVALID_STATUS" });
  }
  // Refuses a malformed `priorities` key before any gh call that targets the pickup column, by any of its names.
  const priorities = resolveColumnRef(targetStatus, [], columnNames).logical === "next_up" ? resolvePriorities(readDevloopsSettings(cwd).priorities) : undefined;

  // 1. Resolve the project, its Status field and the target column
  const client = await openBoard({ env, signal });
  const project = await resolveBoardProject({ owner, selector, client });
  const { statusField, option: targetOption, columnRef } = await resolveStatusColumn({ project, column: targetStatus, columnNames, client });
  // Without readable settings only an exact name counts: an alias can reach a column the settings rename.
  if (configError && (columnRef.logical === "next_up" || columnRef.name !== targetStatus)) throw unresolved();

  // 2. Check if the item is already on the board, from the item's own projectItems
  // (not the whole-board listing, which lags and pages by board position).
  let existing = null;
  try {
    existing = await resolveProjectItem({
      projectId: project.id,
      projectTitle: project.title,
      repo,
      itemRef: { kind: "number", value: itemNumber },
      client,
    });
  } catch (caught) {
    const err = caught as { code?: string; errors?: { type?: string }[] } | undefined;
    // ITEM_NOT_FOUND, or a GRAPHQL_ERROR made only of FORBIDDEN errors (other
    // boards the token cannot read), means "not present". Any other GraphQL error
    // is unverified: rethrow, since the add below would move a present item.
    const onlyForbidden = err?.code === "GRAPHQL_ERROR" && (err.errors?.length ?? 0) > 0 && err.errors!.every((e) => e?.type === "FORBIDDEN");
    if (err?.code !== "ITEM_NOT_FOUND" && !onlyForbidden) throw err;
  }

  // A present card with a Status is never moved; one with none falls through
  // to set the requested Status (skipping the add).
  if (existing && extractStatus(existing) !== null) {
    const existingStatus = extractStatus(existing);
    let issueNumber = null;
    let prNumber = null;
    if (existing.content) {
      if (existing.content.__typename === "Issue") issueNumber = existing.content.number;
      else prNumber = existing.content.number;
    }
    // Stay an idempotent no-op (never move an already-present item — that is
    // `queue move`'s job), but when the requested column differs from where the
    // item actually sits, surface an explicit moved:false signal so callers
    // detect the ignored request instead of silently assuming placement.
    const differentColumn = existingStatus !== null && existingStatus !== columnRef.name;
    return {
      ok: true,
      item: {
        itemId: existing.id,
        issueNumber,
        prNumber,
        status: existingStatus,
        alreadyPresent: true,
        ...(differentColumn
          ? { moved: false, currentColumn: existingStatus, requestedColumn: columnRef.name }
          : {}),
      },
    };
  }

  // 5. Resolve content node ID (issue or PR)
  const contentPayload = await boardWire.getContentRef(client, { owner, repo: repoName, number: itemNumber });
  assertOnlyNotFoundErrors(contentPayload);
  const repoData = contentPayload?.data?.repository;
  const fullResult = repoData?.issueOrPullRequest;
  if (!fullResult) {
    throw Object.assign(
      new Error(`Issue or PR #${itemNumber} not found in "${repo}"`),
      { code: "CONTENT_NOT_FOUND" },
    );
  }

  const labels = contentLabelNames({ content: fullResult });
  let contentId = fullResult.id;
  let issueNumber = fullResult.__typename === "Issue" ? itemNumber : null;
  let prNumber = fullResult.__typename === "PullRequest" ? itemNumber : null;

  // 5b. Refinement-artifact gate: shift the draft-gate check
  // LEFT to enqueue time so an un-refined issue never lands in the Next Up
  // pickup column. Scoped to issues (not PRs) targeting the pickup column —
  // create-pr.mjs auto-enqueues PRs into In Progress, which never trips this.
  let refinement;
  let effectiveTargetOption = targetOption;
  let effectiveColumn = columnRef;
  if (issueNumber !== null && columnRef.logical === "next_up") {
    const decision = await admitToNextUp({ issueNumber, repo, env, runChild: child, signal, repoRoot: cwd, auto: !!args.auto });
    if (decision.action === "divert") {
      const parkedColumn = nonSuccessBoardColumn(cwd);
      // `!`: `resolveStatusColumn` answers only a field with options.
      const options: { id: string; name: string }[] = statusField.options!;
      const parkedRef = resolveColumnRef(parkedColumn, options.map((o) => o.name), columnNames);
      if (parkedRef.logical === "next_up") {
        // A non-success park column equal to the pickup column would divert the
        // un-refined item straight back into Next Up, defeating the gate. Fail
        // closed on that misconfiguration rather than parking into pickup.
        throw Object.assign(
          new Error(`Park column "${parkedColumn}" (queue.nonSuccessStatus) is the pickup column; cannot divert an un-refined item into Next Up.`),
          { code: "INVALID_STATUS" },
        );
      }
      const parkedOption = options.find((o) => o.name === parkedRef.name);
      if (!parkedOption) {
        const available = options.map((o) => o.name).join(", ");
        throw Object.assign(
          new Error(`Park column "${parkedColumn}" (queue.nonSuccessStatus) not found in Status field. Available: ${available}`),
          { code: "COLUMN_NOT_FOUND" },
        );
      }
      effectiveTargetOption = parkedOption;
      effectiveColumn = parkedRef;
      refinement = {
        refined: false,
        diverted: true,
        requestedColumn: columnRef.name,
        parkedColumn: parkedRef.name,
        reason: decision.reason,
        missing: decision.missing,
      };
    } else {
      refinement = { refined: true };
    }
  }

  // 6. Add item to project
  const added = existing ? null : writtenData(await boardWire.sendBoardMutation(client, boardWire.addItemMutation(project.id, contentId)));

  const newItem = existing ?? added?.addProjectV2ItemById?.item;
  if (!newItem) {
    throw Object.assign(new Error("Failed to add item to project"), { code: "MUTATION_FAILED" });
  }

  // 7. Set initial Status
  const placement = await writeStatus({
    projectId: project.id, itemId: newItem.id, fieldId: statusField.id, optionId: effectiveTargetOption.id,
    column: effectiveColumn, repo, labels, priorities, failure: "Failed to set initial Status on new item", client,
  });

  return {
    ok: true,
    item: {
      itemId: newItem.id,
      issueNumber,
      prNumber,
      status: effectiveColumn.name,
      alreadyPresent: Boolean(existing),
    },
    ...(refinement ? { refinement } : {}),
    ...(placement ? { placement } : {}),
  };
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

const SHELL: CommandShell<AddOptions, unknown, Seams> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate: async (args, { env, runChild, cwd: start = process.cwd() }) => {
    const cwd = resolveRepoRoot(start);
    // Resolve the board from .devloops when --project is absent.
    await applyDevloopsBoard(args, cwd);
    return main(args, { env, runChild, cwd });
  },
  formatError: formatCodedError,
  errorExit: classifyQueueExitCode,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, parseCliArgs, runCli };
