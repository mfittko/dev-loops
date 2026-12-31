#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { convertPrToDraft } from "./_draft-transition.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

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
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success — PR is now (or already was) draft
  1  Argument error or gh failure
  2  Wrong --jq or --fields selector`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface PrTarget {
  repo: string;
  pr: number;
}

type ConvertOptions = OutputOptions & PrTarget;

type Runtime = Parameters<typeof convertPrToDraft>[1];

export function parseConvertToDraftCliArgs(argv: string[]): ConvertOptions {
  const args = parseCommandArgs<OutputOptions & { repo?: string; pr?: string }>(argv, { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return { ...options, repo: "", pr: 0 };
  const repo = args.repo?.trim();
  const pr = args.pr === undefined ? undefined : parsePrNumber(args.pr, parseError);
  if (!repo || pr === undefined) throw parseError("convert-to-draft requires --repo and --pr");
  parseRepoSlug(repo);
  return { ...options, repo, pr };
}

export async function convertToDraft(options: PrTarget, { env = process.env, ghCommand = "gh", runChild = defaultRunChild, repoRoot, coordinationSnapshotRoot }: Runtime = {}) {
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
const formatHintedError = (error: unknown) => formatCliError(error, { usage: USAGE });

const SHELL: CommandShell<ConvertOptions, Awaited<ReturnType<typeof convertToDraft>>> = {
  usage: `${USAGE}\n`,
  parse: parseConvertToDraftCliArgs,
  formatArgumentError: formatHintedError,
  formatError: formatHintedError,
  operate: (options, { env, ghCommand, cwd }) => convertToDraft(options, { env, ghCommand, repoRoot: cwd }),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
