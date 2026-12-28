#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { syncBoardStatus as realSyncBoardStatus, loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { validateProjectsRepo, classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";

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

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { code: "INVALID_ARGS", usage: USAGE });
  const args = {};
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
    (arg, i, list) => !(arg === "--item" && (i + 1 >= list.length || list[i + 1].startsWith("-"))),
  );
  const { tokens } = parseArgs({
    args: argvList,
    options: {
      repo: { type: "string" },
      item: { type: "string" },
      pr: { type: "string" },
      "to-column": { type: "string" },
      "logical-column": { type: "string" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      throw Object.assign(new Error(`Unexpected argument: ${token.value}`), { code: "INVALID_ARGS", usage: USAGE });
    }
    if (token.kind !== "option") {
      continue;
    }
    switch (token.name) {
      case "help":
        if (token.value !== undefined) {
          throw Object.assign(new Error(`Unknown flag: ${token.rawName}=${token.value}`), { code: "INVALID_ARGS", usage: USAGE });
        }
        args.help = true;
        break;
      case "repo":
        args.repo = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "item":
        // An empty/whitespace value (`--item ""` from an unfilled template
        // substitution) is the documented "the PR is the queue item" case —
        // leave args.item unset so it falls back to --pr. Bare `--item` forms
        // never reach here: the argv filter above already dropped them.
        if (!token.value?.trim()) break;
        args.item = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "pr":
        args.pr = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "to-column":
        args.toColumn = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "logical-column":
        args.logicalColumn = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw Object.assign(new Error(`Unknown flag: ${token.rawName}`), { code: "INVALID_ARGS", usage: USAGE });
      }
    }
  }
  return args;
}

// ── Validation ───────────────────────────────────────────────────────────

function parseItemNumber(raw, flag = "--item") {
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
function resolveItemNumber(args) {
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
// converges. Exactly one of the two must be given. On a config read/parse
// error loadStateColumnMap falls back to the default names and syncBoardStatus
// surfaces the same error as its own best-effort skip, so no guard is needed.
function resolveTargetColumn(args, cwd) {
  const toColumn = (args.toColumn ?? "").trim();
  const logical = (args.logicalColumn ?? "").trim();
  if (toColumn && logical) {
    throw Object.assign(new Error("--to-column and --logical-column are mutually exclusive"), { code: "INVALID_COLUMN" });
  }
  if (toColumn) return toColumn;
  if (!logical) {
    throw Object.assign(new Error("one of --to-column or --logical-column is required"), { code: "INVALID_COLUMN" });
  }
  if (!LOGICAL_COLUMNS.includes(logical)) {
    throw Object.assign(
      new Error(`--logical-column must be one of ${LOGICAL_COLUMNS.join(", ")}, got "${logical}"`),
      { code: "INVALID_COLUMN" },
    );
  }
  return loadStateColumnMap(cwd).columnNames[logical];
}

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args, { env = process.env, runChild, cwd = process.cwd(), syncBoardStatus = realSyncBoardStatus } = {}) {
  const repo = validateProjectsRepo(args.repo);
  const item = resolveItemNumber(args);
  const toColumn = resolveTargetColumn(args, cwd);

  // syncBoardStatus owns the fail-open contract: a not-configured board, an
  // item not on the board, or any gh/API failure resolves to a skipped/failure
  // result rather than throwing. We surface that result verbatim and exit 0.
  // cwd lets the core move run the pickup-column checks (QUEUE-NEXT-UP-OWNERSHIP).
  // `runChild` goes through as received: a caller's own runner sets a board deadline that refuses the
  // rate-limit retry, and this command keeps the retry.
  return syncBoardStatus(repo, cwd, item, toColumn, env, { runChild, cwd });
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(), runChild, syncBoardStatus } = {}) {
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
    // Help is a success path: clear any pre-existing non-zero process.exitCode
    // so help output can't inherit a leaked failure code.
    process.exitCode = 0;
    return;
  }
  const outputError = preflightFieldsSpec(args.fields, { jq: args.jq, silent: args.silent, stderr }) ?? preflightJqFilter(args.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  // Argument validation errors (bad --repo / --item / no target column) are
  // genuine usage errors → exit 1. Everything past validation is best-effort:
  // syncBoardStatus never throws for board/API conditions, so a parsed command
  // always reports its result on stdout and exits 0.
  let result;
  try {
    result = await main(args, { env, cwd, runChild, syncBoardStatus });
  } catch (err) {
    if (classifyQueueExitCode(err) === 1) {
      stderr.write(`${formatCliError(err)}\n`);
      process.exitCode = 1;
      return;
    }
    // Defensive: any unexpected error stays best-effort/non-fatal — report it
    // as a skip and keep exit 0 (ok:true) so it never blocks the PR/merge caller,
    // unless --jq/--silent turns a filter/predicate into a non-zero exit — same
    // shared contract as the normal result path below.
    process.exitCode = emitResult({ ok: true, skipped: true, reason: err.message ?? "board sync failed" }, { jq: args.jq, silent: args.silent, fields: args.fields, stdout, stderr });
    return;
  }
  // Best-effort contract: result.ok is always true, so without --jq/--silent this
  // always exits 0. An invalid --jq filter still fails closed (exit 2).
  process.exitCode = emitResult(result, { jq: args.jq, silent: args.silent, fields: args.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    // Best-effort: even an unexpected failure must not fail the caller.
    process.stdout.write(JSON.stringify({ ok: true, skipped: true, reason: error.message ?? "board sync failed" }) + "\n");
    // Force the documented exit-0 contract even on this last-resort path.
    process.exitCode = 0;
  });
}

export { main, parseCliArgs, parseItemNumber, runCli };
