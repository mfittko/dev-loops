#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { convertPrToDraft } from "./_draft-transition.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const USAGE = `Usage: convert-to-draft.mjs --repo <owner/name> --pr <number>
Sanctioned wrapper for the ready->draft transition. Converts a ready PR to
draft via the GraphQL convertPullRequestToDraft mutation. Idempotent: an
already-draft PR reports action "already_draft" and exits 0 without mutating
anything. Carries no policy flags.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Output (stdout, JSON):
  { "ok": true, "action": "converted"|"already_draft", "alreadyDraft": false, "repo": "owner/repo", "pr": 17, "isDraft": true }
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success — PR is now (or already was) draft
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message) => buildParseError(USAGE)(message);

export function parseConvertToDraftCliArgs(argv) {
  const args = parseCommandArgs(argv, { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, repo: args.repo?.trim(), pr: undefined, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return options;
  if (args.pr !== undefined) options.pr = parsePrNumber(args.pr, parseError);
  if (!options.repo || options.pr === undefined) throw parseError("convert-to-draft requires --repo and --pr");
  parseRepoSlug(options.repo);
  return options;
}

export async function convertToDraft(options, { env = process.env, ghCommand = "gh", runChild = defaultRunChild, repoRoot, coordinationSnapshotRoot } = {}) {
  const result = await convertPrToDraft({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild, repoRoot, coordinationSnapshotRoot });
  return {
    ok: true,
    action: result.alreadyDraft ? "already_draft" : "converted",
    alreadyDraft: result.alreadyDraft === true,
    repo: options.repo,
    pr: options.pr,
    isDraft: true,
  };
}

// Every failed call of this command names the usage.
const formatHintedError = (error) => formatCliError(error, { usage: USAGE });

const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseConvertToDraftCliArgs,
  formatArgumentError: formatHintedError,
  formatError: formatHintedError,
  operate: (options, { env, ghCommand, cwd }) => convertToDraft(options, { env, ghCommand, repoRoot: cwd }),
  strictPaths: false,
};

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
