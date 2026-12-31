#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { syncBoardStatus as realSyncBoardStatus, loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { validateProjectsRepo, classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";
import { requireDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import type { runChild as runChildType } from "../_cli-primitives.mts";

const LOGICAL_COLUMNS = Object.values(LOGICAL_COLUMN);

const USAGE = `Usage: dev-loops queue sync-status --repo <owner/name> [--item <number>] [--pr <number>]
                                  (--to-column <name> | --logical-column <name>)
       --item wins when both targets are given; --pr is the fallback when
       --item is omitted, empty, or left as a bare flag by a dropped
       template substitution. At least one target is required.
       (dev-loops project sync-status … is a back-compat alias)

Sync a queued issue/PR's board Status column on a dev-loop transition (e.g.
PR opened → "In Progress", merged → "Done"). Resolves the board from .devloops
and uses local gh auth.

This command is BEST-EFFORT and NON-FATAL: a board that is not configured, an
item that is not on the board, a move to Next Up of an issue assigned to
another human (code ASSIGNED_TO_OTHER), a move to Next Up of an issue that
fails the refinement check, or any GitHub API failure exits 0 with a JSON
result describing the skip/failure. It never fails the caller except under
--silent, where a falsy --jq predicate maps to exit 1 by design.

Options:
  --repo <owner/name>     Required. Repository to scope the project search.
  --item <number>         Linked issue/PR number (positive integer). Required
                          unless --pr is given; an empty or whitespace-only value counts as omitted.
  --pr <number>           Move target when --item is omitted (the
                          PR-is-the-queue-item case, e.g. a post-merge sync).
  --to-column <name>      Target Status column (e.g. "In Progress", "Done"). Takes the
                          configured, default or old name of a column; each name of
                          Next Up has the same checks.
  --logical-column <name> Target Status column by logical name (${LOGICAL_COLUMNS.join(", ")}),
                          resolved through .devloops queue.statusColumns so a
                          renamed column still converges. Exactly one of
                          --to-column / --logical-column is required.
  --help, -h              Show this help.

Output (stdout):
  JSON: the syncBoardStatus result, e.g.
    { ok: true, skipped: false, result: { item: { newColumn } } }
    { ok: true, skipped: true, reason: "board not configured" }
    { ok: true, skipped: true, code: "ASSIGNED_TO_OTHER", reason: "..." }

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — always on a parsed command without --silent (best-effort sync; skips/failures
      are reported in JSON); --silent maps a falsy --jq predicate to exit 1
  1 — usage or argument error
  2 — invalid --jq filter
`.trim();

interface Args extends OutputOptions {
  repo?: string;
  item?: string;
  pr?: string;
  toColumn?: string;
  logicalColumn?: string;
}

interface Seams {
  cwd?: string;
  runChild?: typeof runChildType;
  syncBoardStatus?: typeof realSyncBoardStatus;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  // An empty value (`--item ""` from an unfilled template substitution) is the documented
  // "the PR is the queue item" case: args.item stays unset, so --pr is the target.
  item: { type: "string", blank: "omit" },
  pr: { type: "string" },
  "to-column": { type: "string" },
  "logical-column": { type: "string" },
};

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { code: "INVALID_ARGS", usage: USAGE });
  // A dropped `<linked-issue>` template substitution leaves a bare `--item`
  // directly followed by the next flag (or the end of argv). parseArgs would
  // bind that flag as --item's value and requireValue would reject it. The
  // deleted merge hook was only lenient for an EMPTY value or a bare flag at
  // the end of argv; because the documented invocation now places
  // `--item <linked-issue>` mid-command, this deliberately goes further and
  // treats a bare `--item` as omitted in ANY position, so a dropped
  // substitution can never swallow its neighbouring flag. `--item=<value>`
  // and a space-separated real value are untouched.
  const argvList = argv.filter(
    (arg: string, i: number, list: string[]) => !(arg === "--item" && (i + 1 >= list.length || list[i + 1].startsWith("-"))),
  );
  return parseCommandArgs<Args>(argvList, OPTIONS, parseError);
}

// ── Validation ───────────────────────────────────────────────────────────

function parseItemNumber(raw: unknown, flag = "--item") {
  if (!raw || typeof raw !== "string" || raw.trim().length === 0) {
    throw Object.assign(new Error(`${flag} is required`), { code: "INVALID_ITEM" });
  }
  const trimmed = raw.trim();
  const asNum = Number(trimmed);
  if (Number.isInteger(asNum) && asNum > 0 && String(asNum) === trimmed) {
    return asNum;
  }
  throw Object.assign(new Error(`${flag} must be a positive integer, got "${raw}"`), { code: "INVALID_ITEM" });
}

// The move target is --item when given, else --pr (the PR-is-the-queue-item
// case a post-merge sync uses when no linked issue was passed).
function resolveItemNumber(args: Args) {
  if (typeof args.item === "string" && args.item.trim().length > 0) {
    return parseItemNumber(args.item);
  }
  if (args.pr !== undefined) {
    return parseItemNumber(args.pr, "--pr");
  }
  throw Object.assign(new Error("--item is required (or --pr as the move target)"), { code: "INVALID_ITEM" });
}

// --to-column takes the configured, default or old name of a column; --logical-column resolves through
// the .devloops statusColumns mapping, so a board that renamed e.g. Done still
// converges. Exactly one of the two must be given. loadStateColumnMap does not
// throw on a broken file; main() refuses it before any board call.
function resolveTargetColumn(args: Args, cwd: string): string {
  const toColumn = (args.toColumn ?? "").trim();
  const logical = (args.logicalColumn ?? "").trim();
  if (toColumn && logical) {
    throw Object.assign(new Error("--to-column and --logical-column are mutually exclusive"), { code: "INVALID_COLUMN" });
  }
  if (toColumn) return toColumn;
  if (!logical) {
    throw Object.assign(new Error("one of --to-column or --logical-column is required"), { code: "INVALID_COLUMN" });
  }
  const key = LOGICAL_COLUMNS.find((name) => name === logical);
  if (!key) {
    throw Object.assign(
      new Error(`--logical-column must be one of ${LOGICAL_COLUMNS.join(", ")}, got "${logical}"`),
      { code: "INVALID_COLUMN" },
    );
  }
  return loadStateColumnMap(cwd).columnNames[key];
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args: Args, { env = process.env, runChild, cwd: start = process.cwd(), syncBoardStatus = realSyncBoardStatus }: Seams & { env?: NodeJS.ProcessEnv } = {}) {
  const cwd = resolveRepoRoot(start);
  const repo = validateProjectsRepo(args.repo);
  const item = resolveItemNumber(args);
  const toColumn = resolveTargetColumn(args, cwd);
  // A broken settings file must not move a card to a default column; operate() reports it as the skip reason.
  await requireDevloopsSettings(cwd);

  // syncBoardStatus owns the fail-open contract: a not-configured board, an
  // item not on the board, or any gh/API failure resolves to a skipped/failure
  // result rather than throwing. We surface that result verbatim and exit 0.
  // cwd lets the core move run the pickup-column checks (QUEUE-NEXT-UP-OWNERSHIP).
  // `runChild` goes through as received: a caller's own runner sets a board deadline that refuses the
  // rate-limit retry, and this command keeps the retry.
  return syncBoardStatus(repo, cwd, item, toColumn, env, { runChild, cwd });
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

// Argument validation errors (bad --repo / --item / no target column) are genuine
// usage errors → exit 1. Everything past validation is best-effort: syncBoardStatus
// never throws for board/API conditions, and any unexpected error is reported as a
// skip with exit 0 (ok:true), so it never blocks the PR/merge caller. --jq/--silent
// apply to that skip as to any result.
async function operate(args: Args, { env, cwd = process.cwd(), runChild, syncBoardStatus }: CommandContext & Seams) {
  try {
    return await main(args, { env, cwd, runChild, syncBoardStatus });
  } catch (err) {
    if (classifyQueueExitCode(err) === 1) throw err;
    return { ok: true, skipped: true, reason: (err instanceof Error ? err.message : undefined) ?? "board sync failed" };
  }
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof operate>>, Seams> = { usage: USAGE, parse: parseCliArgs, operate, formatError: formatCliError, strictPaths: false };

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, parseCliArgs, parseItemNumber, runCli };
