#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseIssueNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import {
  selectLinkedIssuePr,
  detectLinkedIssuePr,
} from "@dev-loops/core/github/issue-ops";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
export { selectLinkedIssuePr, detectLinkedIssuePr };
const USAGE = `Usage: detect-linked-issue-pr.mjs --repo <owner/name> --issue <number>
Detect whether an issue already has an open linked pull request in the same repository.
This helper owns linked-event query pagination and deterministic selection.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --issue <number>      Issue number
Success output (stdout, JSON):
  {
    "ok": true,
    "repo": "owner/name",
    "issue": 85,
    "hasOpenLinkedPr": true|false,
    "prNumber": 90|null,
    "prUrl": "..."|null,
    "selection"?: {
      "eventType": "CONNECTED_EVENT"|"CROSS_REFERENCED_EVENT",
      "eventCreatedAt": "..."
    },
    "hasPriorClosedUnmergedPr"?: true|false,
    "priorClosedUnmergedPrNumber"?: 149|null,
    "priorClosedUnmergedPrUrl"?: "..."|null
  }
When hasOpenLinkedPr is false, the output also includes hasPriorClosedUnmergedPr,
priorClosedUnmergedPrNumber, and priorClosedUnmergedPrUrl reflecting any same-repo
linked PR that was closed without merging.
Error output (stderr, JSON):
  Argument/usage errors:
    ${JQ_OUTPUT_ERROR_ENVELOPE}
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);
type DetectOptions = OutputOptions & { repo: string; issue: number };
export function parseDetectLinkedIssuePrCliArgs(argv: string[]): DetectOptions {
  const args = parseCommandArgs<OutputOptions & { repo?: string; issue?: string }>(argv, { ...COMMAND_OPTIONS, repo: { type: "string" }, issue: { type: "string" } }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return { ...options, repo: "", issue: 0 };
  const repo = args.repo?.trim();
  const issue = args.issue === undefined ? undefined : parseIssueNumber(args.issue, parseError);
  if (repo === undefined || issue === undefined) {
    throw parseError("Linked PR detection requires both --repo <owner/name> and --issue <number>");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return { ...options, repo, issue };
}
const SHELL: CommandShell<DetectOptions, Awaited<ReturnType<typeof detectLinkedIssuePr>>> = {
  usage: `${USAGE}\n`,
  parse: parseDetectLinkedIssuePrCliArgs,
  operate: (options, { env, ghCommand }) => detectLinkedIssuePr({ repo: options.repo, issue: options.issue }, { env, ghCommand }),
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
