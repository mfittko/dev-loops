#!/usr/bin/env node
import {
  buildParseError,
  formatCliError,
  isDirectCliRun,
} from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { HANDOFF_RECOVERY, runReadyChecks, type ReadySeams } from "../github/_ready-checks.mts";
import { evaluatePrSizeBudget } from "./check-size-budget.mts";
import { evaluateCommentDiscipline } from "./check-comment-discipline.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { CommentTrustConfigError, loadCommentTrustConfig, TRUST_REFUSAL } from "../github/_comment-trust-config.mts";

const USAGE = `Usage:
  pre-pr-ready-gate.mjs --repo <owner/name> --pr <number>

Gate guard for gh pr ready (draft → ready-for-review transition). Runs the
readiness checks of ready-for-review.mjs in its order, so it also refuses a PR
that is not a draft, has a spike or title marker or (unless
gates.draft.requireCi is false) has CI that is not green. Blocks
unless a visible clean draft_gate checkpoint verdict exists for the PR's
current head SHA (on either surface it can live on: the round's PR review, or
a legacy verdict issue comment) AND the fail-closed PR size budget
(gates.size) does not return a block outcome (an evidence failure; an
escalate outcome proceeds) AND — for a tracker-backed PR
(one or more closing issue references) — the PR's own body passes the
PR-description contract (Acceptance criteria + Definition of done checklists,
an explicit Non-goals section, and a Closes #N/Fixes #N reference; issue
#1863). This is the guard the raw \`gh pr ready\` hook path runs. Also enforces the fail-closed ADR tripwire (issue
#1867): a PR touching a decision-shaped surface (the trigger list is in
skills/docs/decision-record-contract.md) must add/update a
docs/decisions/NNNN-*.md record or carry \`adr-tripwire:allow <reason>\` in its
PR body. The ADR waiver is body-derived and honored identically on this raw
path. Also enforces the fail-closed
comment-discipline guard (LOCAL-COMMENT-DISCIPLINE, issue #2054): a newly added
runtime-source comment citing issue-number chronology or over the design-essay
threshold blocks unless it carries the inline \`comment-discipline:allow\`
marker; diff-scoped and added-lines-only, so it never flags pre-existing
comments.

Exit codes:
  0  Every readiness check passes — ready transition is allowed
  1  A readiness check refuses, or a read failed — transition blocked
  3  Comment trust config refused (stderr JSON with a state field)

Output (stdout, JSON on success):
  {
    "ok": true,
    "repo": "owner/repo",
    "pr": 17,
    "currentHeadSha": "abc1234",
    "draftGateSatisfied": true,
    "draftGate": { "visible": true, "headSha": "abc1234", "verdict": "clean", ... },
    "sizeBudget": { "outcome": "pass"|"escalate", ... },
    "adrTripwire": { "outcome": "pass", "satisfiedBy": "adr"|"waiver"|null, ... },
    "prBodySpec": { "ok": true, "checker": "validate-pr-body-spec", ... } | null
  }
  ("prBodySpec" is null for a PR with no closing issue reference — that path
  stays the lightweight/issue-less path's job, unchanged.)

Error output (stderr, JSON):
  { "ok": false, "error": "<reason>", "recovery"?: "...", "approvalHandoff"?: { ... },
    "code"?: "...", "configError"?: { ... }, "hint"?: "..." }
${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Options extends OutputOptions {
  repo?: string;
  pr?: number;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } };

export function parsePrePrReadyGateCliArgs(argv: readonly string[]): Options {
  const args = parseCommandArgs<OutputOptions & { repo?: string; pr?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: Options = { help: false, ...args, repo: args.repo?.trim(), pr: undefined };
  if (options.help) return options;
  if (args.pr !== undefined) options.pr = parsePrNumber(args.pr, parseError);
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("pre-pr-ready-gate requires both --repo <owner/name> and --pr <number>");
  }
  try { parseRepoSlug(options.repo); } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

type Seams = Omit<ReadySeams, "skipCiPrecondition">;

export async function prePrReadyGate(parsed: Options, { runChild = defaultRunChild, ...seams }: Seams = {}): Promise<{ ok: boolean; [key: string]: unknown }> {
  // cast: the parser requires both for a run without --help.
  const options = parsed as Options & { repo: string; pr: number };
  const { headSha, refusal, report } = await runReadyChecks(options, { evaluatePrSizeBudget, evaluateCommentDiscipline, ...seams, runChild });
  const call = { repo: options.repo, pr: options.pr, currentHeadSha: headSha };
  if (!refusal) return { ok: true, ...call, ...report };
  const { error, ...extra } = refusal;
  return { ok: false, error, ...call, ...report, ...extra, ...(extra.approvalHandoff ? { recovery: HANDOFF_RECOVERY } : {}) };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof prePrReadyGate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parsePrePrReadyGateCliArgs,
  operate: (options, context) => prePrReadyGate(options, context as Seams),
  loadTrust: () => loadCommentTrustConfig(),
  // A failed gate prints its result on stderr.
  outputToStderr: (result) => !result.ok,
  formatError: (error) => (error instanceof CommentTrustConfigError ? TRUST_REFUSAL.formatError(error) : formatCliError(error, { usage: USAGE })),
  errorExit: TRUST_REFUSAL.errorExit,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
