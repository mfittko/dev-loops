#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { applyDevloopsBoard, parseItemRef, resolveProjectSelector } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { main as moveItem, type MoveQueueItemOptions } from "@dev-loops/core/projects/move-queue-item";
import { classifyQueueExitCode, validateProjectsRepo } from "@dev-loops/core/projects/projects-access";

interface MoveOptions extends OutputOptions {
  repo?: string;
  project?: string;
  projectTitle?: string;
  item?: string;
  toColumn?: string;
}

interface Seams {
  cwd?: string;
}

/** The command layer of the move: parse the words into the typed request of core. */
async function main(args: { repo?: string; project?: string; projectTitle?: string; item?: string; toColumn?: string }, options?: MoveQueueItemOptions) {
  return moveItem(
    { repo: validateProjectsRepo(args.repo), project: resolveProjectSelector(args), item: parseItemRef(args.item), toColumn: args.toColumn ?? "" },
    options,
  );
}

const USAGE = `Usage: dev-loops queue move --repo <owner/name> --project <number|id|board-uri> --item <number|node-id> --to-column <name>
       (dev-loops project move … is a back-compat alias)

Move a GitHub Projects V2 item between Status columns.

Options:
  --repo <owner/name>                 Required. Repository to scope the project search.
  --project <number|id|board-uri>     Project number, node ID, or board URI
                                      (e.g. https://github.com/users/me/projects/3).
                                      When omitted, resolved from .devloops
                                      tracker.board number / title.
  --item <number|node-id>             Required. Item to move: issue/PR number, or project item node ID.
  --to-column <name>                  Required. Target Status column (e.g. "Next Up", "In Progress").
                                      Takes the configured, default or old name of a column; each
                                      name of Next Up has the same checks.
  --help, -h                          Show this help.

Output (stdout):
  JSON: { ok: true, item: { itemId, issueNumber, prNumber, previousColumn, newColumn }, placement? }
  placement (present only when the item moved into the pickup column): { ok: true, afterId } once
  placed by priority label (level P0 first, then P1 to P3, then none; labels from the .devloops
  priorities key; arrival order inside a priority), or { ok: false, reason, recovery } when the board read or position write failed. The Status write
  stands on failure; run "queue reorder".

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, column, or item not found
  4 — issue targets the pickup column without a refinement artifact, or whose
      spec changed after its latest grill (spec_changed_since_grill), or is
      assigned to another human (ASSIGNED_TO_OTHER)
`.trim();

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  project: { type: "string" },
  item: { type: "string" },
  "to-column": { type: "string" },
};

function parseCliArgs(argv: readonly string[]): MoveOptions {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
  return parseCommandArgs<MoveOptions>(argv, OPTIONS, parseError);
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

const SHELL: CommandShell<MoveOptions, unknown, Seams> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate: async (args, { env, cwd: start = process.cwd() }) => {
    const cwd = resolveRepoRoot(start);
    // Resolve the board from .devloops when --project is absent.
    await applyDevloopsBoard(args, cwd);
    return main(args, { env, cwd });
  },
  formatError: formatCodedError,
  errorExit: classifyQueueExitCode,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, runCli };
