#!/usr/bin/env node
import { CommentTrustConfigError, loadCommentTrustConfig, TRUST_REFUSAL } from "./_comment-trust-config.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { readyForReview } from "./ready-for-review.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage: restore-ready.mjs --repo <owner/name> --pr <number>
Restores a transient draft PR to ready when CI is still blocking (the
transient-draft restore direction: convert-to-draft.mjs's counterpart).
Reuses every ready-for-review.mjs guard — draft state, title markers, clean
current-head draft_gate evidence, zero unresolved gate-authored review
threads, size budget, ADR tripwire, comment discipline, and the PR-body spec
— EXCEPT the CI precondition, which this script disables through an internal
runtime seam (no CLI flag exists on this script or on ready-for-review.mjs to
skip CI). The skip is redundant for a verdict posted at the current head: it
already carried the gates.draft.requireCi precondition when it was posted. A
carried verdict (ADR 0186) was posted at an earlier head, so green current-head
CI is required for it.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success — PR is marked ready again
  1  Argument error, config load failure, gh or git failure, or a ready-for-review.mjs guard refused
  2  Wrong --jq or --fields selector
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

type RestoreOptions = OutputOptions & { repo: string; pr: number };

export function parseRestoreReadyCliArgs(argv: string[]): RestoreOptions {
  const args = parseCommandArgs<OutputOptions & { repo?: string; pr?: string }>(argv, { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return { ...options, repo: "", pr: 0 };
  const repo = args.repo?.trim();
  const pr = args.pr === undefined ? undefined : parsePrNumber(args.pr, parseError);
  if (!repo || pr === undefined) throw parseError("restore-ready requires --repo and --pr");
  parseRepoSlug(repo);
  return { ...options, repo, pr };
}

export async function restoreReady(options: Parameters<typeof readyForReview>[0], runtime: Parameters<typeof readyForReview>[1] = {}) {
  return readyForReview(options, { ...runtime, skipCiPrecondition: true });
}

// Every failed call of this command names the usage.
const formatHintedError = (error: unknown) => formatCliError(error, { usage: USAGE });

const SHELL: CommandShell<RestoreOptions, Awaited<ReturnType<typeof restoreReady>>> = {
  usage: `${USAGE}\n`,
  parse: parseRestoreReadyCliArgs,
  formatArgumentError: formatHintedError,
  ...TRUST_REFUSAL,
  formatError: (error) => (error instanceof CommentTrustConfigError ? TRUST_REFUSAL.formatError(error) : formatHintedError(error)),
  loadTrust: (_options, { cwd }) => loadCommentTrustConfig({ repoRoot: cwd }),
  operate: (options, { env, ghCommand, cwd }) => restoreReady(options, { env, ghCommand, repoRoot: cwd }),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
