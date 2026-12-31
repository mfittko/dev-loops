#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { applyDevloopsBoard, resolveProjectSelector, parseItemRef } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { validateProjectsRepo, resolveProjectItem, resolveBoardProject, classifyQueueExitCode, openBoard, boardWire, writtenData } from "@dev-loops/core/projects/projects-access";

const USAGE = `Usage: dev-loops queue remove --repo <owner/name> --project <number|id|board-uri> --item <number|node-id>
       (dev-loops project remove … is a back-compat alias)

Remove one mistakenly added item from a GitHub Projects V2 board. This is the
sanctioned writer for board-item removal; never run a raw deleteProjectV2Item
GraphQL mutation. Completion is proven by a direct item lookup after the delete,
because the whole-board listing is eventually consistent. Removal is not a
routine action: use it only to undo a wrong "queue add".

Options:
  --repo <owner/name>                 Required. Repository to scope the project search.
  --project <number|id|board-uri>     Project number, node ID, or board URI. When
                                      omitted, resolved from .devloops tracker.board.
  --item <number|node-id>             Required. Issue/PR number, or project item node ID.
  --help, -h                          Show this help.

Output (stdout):
  JSON: { ok: true, item: { itemId, issueNumber, prNumber, removed: true, verifiedAbsent: true } }

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / item still present after delete / malformed .devloops (CONFIG_ERROR)
  3 — project or item not found
`.trim();

interface Args extends OutputOptions {
  repo?: string;
  project?: string;
  projectTitle?: string;
  item?: string;
}

interface Seams {
  cwd?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  // This command reads `--help=<value>` as help.
  help: { type: "boolean", short: "h", inline: "ignore" },
  repo: { type: "string" },
  project: { type: "string" },
  item: { type: "string" },
};

export function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
  return parseCommandArgs<Args>(argv, OPTIONS, parseError);
}

export async function main(args: Args, { env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const repo = validateProjectsRepo(args.repo);
  const [owner] = repo.split("/");
  const selector = resolveProjectSelector(args);
  const itemRef = parseItemRef(args.item);

  const client = await openBoard({ env });
  const project = await resolveBoardProject({ owner, selector, client });

  const match = await resolveProjectItem({ projectId: project.id, projectTitle: project.title, repo, itemRef, client });
  const issueNumber = match.content?.__typename === "PullRequest" ? null : (match.content?.number ?? null);
  const prNumber = match.content?.__typename === "PullRequest" ? match.content.number : null;

  const data = writtenData(await boardWire.sendBoardMutation(client, boardWire.deleteItemMutation(project.id, match.id)));
  if (!data?.deleteProjectV2Item?.deletedItemId) {
    throw Object.assign(new Error("Failed to remove item from project"), { code: "MUTATION_FAILED" });
  }

  // The direct lookup (not the eventually consistent board listing) must now
  // report the item absent; the lookup throws ITEM_NOT_FOUND exactly then.
  try {
    await resolveProjectItem({ projectId: project.id, projectTitle: project.title, repo, itemRef, client });
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ITEM_NOT_FOUND") {
      return { ok: true, item: { itemId: match.id, issueNumber, prNumber, removed: true, verifiedAbsent: true } };
    }
    throw err;
  }
  throw Object.assign(new Error(`Item ${match.id} is still present on the board after the delete mutation`), { code: "REMOVAL_NOT_CONFIRMED" });
}

async function operate(args: Args, { env, cwd = process.cwd() }: CommandContext & Seams) {
  await applyDevloopsBoard(args, resolveRepoRoot(cwd), undefined);
  return main(args, { env });
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>, Seams> = { usage: USAGE, parse: parseCliArgs, operate, formatError: formatCodedError, errorExit: classifyQueueExitCode, strictPaths: false };

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
