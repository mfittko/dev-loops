#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseIssueNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import {
  selectLinkedIssuePr,
  detectLinkedIssuePr,
} from "@dev-loops/core/github/issue-ops";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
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
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message) => buildParseError(USAGE)(message);
export function parseDetectLinkedIssuePrCliArgs(argv) {
  const args = parseCommandArgs(argv, { ...COMMAND_OPTIONS, repo: { type: "string" }, issue: { type: "string" } }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, repo: args.repo?.trim(), issue: undefined, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return options;
  if (args.issue !== undefined) options.issue = parseIssueNumber(args.issue, parseError);
  if (options.repo === undefined || options.issue === undefined) {
    throw parseError("Linked PR detection requires both --repo <owner/name> and --issue <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseDetectLinkedIssuePrCliArgs,
  operate: (options, { env, ghCommand }) => detectLinkedIssuePr({ repo: options.repo, issue: options.issue }, { env, ghCommand }),
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
