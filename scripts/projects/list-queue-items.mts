#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { applyDevloopsBoard } from "./_resolve-project.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { main } from "@dev-loops/core/projects/list-queue-items";
import { classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";
import { detectRepoSlug } from "@dev-loops/core/github/repo-slug";

const USAGE = `Usage: dev-loops queue list [--repo <owner/name>] [--project <number|id>] [--column <name>] [--limit <n>]
       dev-loops queue list [--repo <owner/name>] [--project <number|id>] --summary [--done-limit <n>]
       (dev-loops project list … is a back-compat alias)

List GitHub Projects V2 items filtered by Status column, ordered by position
ascending. Returns machine-readable JSON.

Options:
  --repo <owner/name>     Repository to scope the project search. Auto-detected
                          from the git origin remote (github.com only) when
                          omitted; pass explicitly to override.
  --project <number|id>   Project number (integer) or node ID. When omitted,
                          resolved from the .devloops tracker.board
                          number / title.
  --column <name>         Filter items by Status column value (e.g. "Next Up").
                          Takes the configured, default or old name of a column.
  --limit <n>             Return at most <n> items (flat mode only).
  --summary               Whole-board digest grouped by Status column, in board
                          column order. Emits { ok, groups: { <status>: { count, items } } }.
  --table                 Render the flat item list as aligned human-readable
                          columns (number, status, title) instead of JSON.
                          Composes with --column/--limit. Mutually exclusive
                          with --summary, --jq, and --silent. JSON stays the
                          default and is unchanged when --table is omitted.
  --group-by status       Alias for --summary. Only "status" is supported.
  --done-limit <n>        With --summary: cap the "Done" group's items array to
                          <n> (or the last/terminal board column if no column is
                          named "Done"). Count stays the true total; use 0 for
                          counts only.
  --help, -h              Show this help.

Grouping / aggregation is done via --summary (this mode). Do NOT pipe flat
output through inline parsers (e.g. \`| python3\`) or reduce/group_by jq filters
to build a per-status digest — the summary mode is the sanctioned one-call path.

--summary is mutually exclusive with --column and --limit (both exit 1).

Known limit: GitHub's whole-board item listing can lag behind GitHub and leave
out newly added items for hours. This command reads that listing and cannot
work around the lag. \`queue move\` and \`queue reorder\` (except
\`by-priority\`) do not depend on it: they look items up from the issue side
or by item node ID. \`queue reorder by-priority\` takes no item ref and reads
this same listing to scan every Next Up card by position.

Output (stdout):
  flat:    { ok: true, items: [{ issueNumber, prNumber, title, url, itemId, contentId, contentState, status }, ...] }
  summary: { ok: true, groups: { "<Status>": { count, items: [ <item>, ... ] }, ... } }

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter
  3 — project, field, or column not found
`.trim();

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
  const args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      column: { type: "string" },
      limit: { type: "string" },
      summary: { type: "boolean" },
      table: { type: "boolean" },
      "group-by": { type: "string" },
      "done-limit": { type: "string" },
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
      case "column":
        args.column = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "limit": {
        const raw = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        const val = Number(raw);
        if (!Number.isInteger(val) || val < 1) {
          throw parseError(`--limit must be a positive integer, got "${raw}"`);
        }
        args.limit = val;
        break;
      }
      case "summary":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.summary = true;
        break;
      case "table":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.table = true;
        break;
      case "group-by": {
        const val = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        if (val !== "status") {
          throw parseError(`--group-by only supports "status", got "${val}"`);
        }
        args.summary = true;
        break;
      }
      case "done-limit": {
        const raw = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        const val = Number(raw);
        if (!Number.isInteger(val) || val < 0) {
          throw parseError(`--done-limit must be a non-negative integer, got "${raw}"`);
        }
        args.doneLimit = val;
        break;
      }
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw parseError(`Unknown flag: ${token.rawName}`);
      }
    }
  }
  return args;
}

export function renderItemsTable(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return "No items.\n";
  }
  const rows = items.map((item) => [
    item.issueNumber !== null && item.issueNumber !== undefined
      ? `#${item.issueNumber}`
      : item.prNumber !== null && item.prNumber !== undefined
        ? `PR #${item.prNumber}`
        : "-",
    typeof item.status === "string" && item.status.length > 0 ? item.status : "-",
    typeof item.title === "string" ? item.title : "",
  ]);
  const numberWidth = Math.max(...rows.map(([number]) => number.length));
  const statusWidth = Math.max(...rows.map(([, status]) => status.length));
  return rows
    .map(([number, status, title]) => `${number.padEnd(numberWidth)}  ${status.padEnd(statusWidth)}  ${title}`.trimEnd())
    .map((line) => `${line}\n`)
    .join("");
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
  if (args.table && (args.summary || args.jq !== undefined || args.silent)) {
    stderr.write(`${formatCliError(Object.assign(new Error("--table is a human-readable flat render; it is mutually exclusive with --summary, --jq, and --silent"), { usage: USAGE }))}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    if (!args.repo) {
      const detected = detectRepoSlug(cwd);
      if (detected) {
        args.repo = detected;
      } else {
        throw Object.assign(
          new Error("--repo is required and could not be auto-detected from the git origin remote. Set an origin remote pointing at a github.com repo, or pass --repo <owner/name>."),
          { code: "INVALID_REPO" },
        );
      }
    }

    // Resolve the board from .devloops when --project is absent.
    applyDevloopsBoard(args, cwd);

    const result = await main(args, { env, cwd });
    if (args.table) {
      stdout.write(renderItemsTable(result.items));
      return;
    }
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
