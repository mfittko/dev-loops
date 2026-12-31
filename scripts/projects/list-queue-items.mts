#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { applyDevloopsBoard } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseCommandArgs } from "../_cli-primitives.mts";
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
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, or column not found
`.trim();

interface Args extends OutputOptions {
  repo?: string;
  project?: string;
  projectTitle?: string;
  column?: string;
  limit?: number;
  summary?: boolean;
  table?: boolean;
  doneLimit?: number;
}

interface Seams {
  cwd?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  project: { type: "string" },
  column: { type: "string" },
  limit: { type: "string", integer: 1 },
  summary: { type: "boolean", inline: "refuse" },
  table: { type: "boolean", inline: "refuse" },
  "group-by": { type: "string" },
  "done-limit": { type: "string", integer: 0 },
};

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
  const { groupBy, ...args } = parseCommandArgs<Args & { groupBy?: string }>(argv, OPTIONS, parseError);
  if (args.help) return args;
  if (groupBy !== undefined) {
    if (groupBy !== "status") throw parseError(`--group-by only supports "status", got "${groupBy}"`);
    args.summary = true;
  }
  if (args.table && (args.summary || args.jq !== undefined || args.silent)) {
    throw parseError("--table is a human-readable flat render; it is mutually exclusive with --summary, --jq, and --silent");
  }
  return args;
}

export function renderItemsTable(items: readonly { issueNumber?: number | null; prNumber?: number | null; status?: string | null; title?: string | null }[] | undefined) {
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

async function operate(args: Args, { env, cwd = process.cwd() }: CommandContext & Seams) {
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
  const root = resolveRepoRoot(cwd);
  await applyDevloopsBoard(args, root, undefined);

  // `repo` is set above.
  return main({ ...args, repo: args.repo! }, { env, cwd: root });
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>, Seams> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate,
  render: (result, args) => (args.table && "items" in result ? renderItemsTable(result.items) : undefined),
  formatError: formatCodedError,
  errorExit: classifyQueueExitCode,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, parseCliArgs, runCli };
