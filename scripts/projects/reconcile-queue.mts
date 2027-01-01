#!/usr/bin/env node
// Reconcile board Status columns from live GitHub state. The operation is in scripts/loop/_reconcile-queue.mts.
import { isDirectCliRun } from "../_core-helpers.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { parseCommandArgs, type runChild as runChildType } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { main } from "../loop/_reconcile-queue.mts";
import { classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";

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
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, or column not found
`.trim();

interface Args extends OutputOptions {
  repo?: string;
  project?: string;
}

interface Seams {
  cwd?: string;
  runChild?: typeof runChildType;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, project: { type: "string" } };

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE, code: "INVALID_ARGS" });
  return parseCommandArgs<Args>(argv, OPTIONS, parseError);
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>, Seams> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate: (args, { env, runChild, cwd = process.cwd() }) => main(args, { env, runChild, cwd }),
  formatError: formatCodedError,
  errorExit: classifyQueueExitCode,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { parseCliArgs, runCli };
