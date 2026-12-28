#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { applyDevloopsBoard, resolveProjectSelector, parseItemRef } from "./_resolve-project.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli } from "../lib/jq-output.mts";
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
  2 — GitHub API error / invalid --jq filter / item still present after delete
  3 — project or item not found
`.trim();

const OPTIONS = {
  ...COMMAND_OPTIONS,
  // This command reads `--help=<value>` as help.
  help: { type: "boolean", short: "h", inline: "ignore" },
  repo: { type: "string" },
  project: { type: "string" },
  item: { type: "string" },
};

export function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
  return parseCommandArgs(argv, OPTIONS, parseError);
}

export async function main(args, { env = process.env } = {}) {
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
    if (err?.code === "ITEM_NOT_FOUND") {
      return { ok: true, item: { itemId: match.id, issueNumber, prNumber, removed: true, verifiedAbsent: true } };
    }
    throw err;
  }
  throw Object.assign(new Error(`Item ${match.id} is still present on the board after the delete mutation`), { code: "REMOVAL_NOT_CONFIRMED" });
}

async function operate(args, { env, cwd = process.cwd() }) {
  applyDevloopsBoard(args, cwd);
  return main(args, { env });
}

const SHELL = { usage: USAGE, parse: parseCliArgs, operate, formatError: formatCodedError, errorExit: classifyQueueExitCode, strictPaths: false };

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
