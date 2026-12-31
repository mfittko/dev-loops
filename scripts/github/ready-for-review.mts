#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild } from "../_cli-primitives.mts";
import { markPrReady } from "./_draft-transition.mts";
import { fetchPrState, HANDOFF_RECOVERY, runReadyChecks, type ReadySeams } from "./_ready-checks.mts";
import { evaluatePrSizeBudget } from "../loop/check-size-budget.mts";
import { evaluateCommentDiscipline } from "../loop/check-comment-discipline.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL } from "./_comment-trust-config.mts";

const USAGE = `Usage: ready-for-review.mjs --repo <owner/name> --pr <number>
Wrapper around gh pr ready that enforces gate-evidence validation and the
fail-closed PR size budget (gates.size): a block outcome (an evidence failure:
config errors, an ambiguous diff, a missing full diff or a t1/t3 pattern that
drops to zero) prevents the draft exit. An escalate outcome (every size
crossing, including a diff whose size is unavailable) does not block; it is
recorded on the result and needs a fresh head-pinned operator approval at merge.
There is no size waiver flag.

For a tracker-backed PR (one or more closing issue references), also enforces
the PR-description contract on the PR's own body (Acceptance criteria +
Definition of done checklists, an explicit Non-goals section, and a
Closes #N/Fixes #N reference; issue #1863) — no waiver surface for this
check.

Also enforces the fail-closed ADR tripwire (issue #1867): a PR touching a
decision-shaped surface (the trigger list is in
skills/docs/decision-record-contract.md) must add/update a
docs/decisions/NNNN-*.md record or carry \`adr-tripwire:allow <reason>\` in
its PR body. The waiver is
body-derived, so no flag surface exists or is needed.

Also enforces the fail-closed comment-discipline guard
(LOCAL-COMMENT-DISCIPLINE, issue #2054): a newly added runtime-source comment
citing issue-number chronology or over the design-essay threshold blocks unless
it carries the inline \`comment-discipline:allow\` marker; diff-scoped and
added-lines-only, so it never flags pre-existing comments.

Also refuses a PR whose body carries the \`dev-loops:spike-pr no-merge\` marker
line (ADR 0293); no waiver surface exists.

${JQ_OUTPUT_USAGE}`;
const parseError = (message: string) => buildParseError(USAGE)(message);
const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } };

/** A parsed call: the parser refused a missing repo or number. */
type ReadyRequest = OutputOptions & { repo: string; pr: number };
type Seams = Omit<ReadySeams, "env" | "ghCommand" | "skipCiPrecondition"> & { coordinationSnapshotRoot?: string };

export function parseReadyForReviewCliArgs(argv: readonly string[]): ReadyRequest {
  const { repo, pr, help, ...rest } =
    parseCommandArgs<OutputOptions & { repo?: string; pr?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  // `as`: a help run has no repo and number, and the runner reads only `help` from it.
  const opts = { repo: undefined, pr: undefined, ...rest, help: false } as unknown as ReadyRequest;
  if (help) return { ...opts, help };
  opts.repo = repo?.trim() as string;
  if (pr !== undefined) opts.pr = parsePrNumber(pr, parseError);
  if (!opts.repo || opts.pr === undefined) throw parseError("ready-for-review requires --repo and --pr");
  parseRepoSlug(opts.repo);
  return opts;
}

// `skipCiPrecondition` is a runtime-only seam (no CLI flag on this script):
// restore-ready.mjs calls readyForReview() directly with it set, so the CI
// precondition can never be skipped through this script's own CLI surface.
export async function readyForReview(options: { repo: string; pr: number }, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild: runChildImpl = runChild, coordinationSnapshotRoot, ...seams }: ReadySeams & Seams = {}) {
  const gh = { env, ghCommand, runChild: runChildImpl };
  const { headSha, refusal, report } = await runReadyChecks(options, { evaluatePrSizeBudget, evaluateCommentDiscipline, ...seams, ...gh, repoRoot });
  if (refusal) {
    const { error, recovery, approvalHandoff } = refusal;
    throw Object.assign(new Error(error), recovery ? { recovery } : {}, approvalHandoff ? { approvalHandoff } : {});
  }
  // restore-ready skipped CI, so the marker verdict is the only evidence that the
  // head is clean: re-read the head before the write and refuse a push mid-run.
  if (seams.skipCiPrecondition === true) {
    const recheck = await fetchPrState({ repo: options.repo, pr: options.pr }, gh);
    if (recheck.headRefOid !== headSha) {
      throw new Error(`PR #${options.pr} head changed from ${headSha.slice(0,7)} to ${recheck.headRefOid ? recheck.headRefOid.slice(0,7) : "unknown"} since draft_gate evidence was read; refusing to restore ready. Re-run restore-ready.`);
    }
  }
  await markPrReady({ repo: options.repo, pr: options.pr }, { ...gh, repoRoot, coordinationSnapshotRoot });
  const { draftGateSatisfied, unresolvedGateThreadCount, sizeBudget, adrTripwire, prBodySpec } = report;
  return { ok: true, action: "marked_ready", repo: options.repo, pr: options.pr, headSha, draftGateSatisfied, unresolvedGateThreadCount, sizeBudget, adrTripwire, prBodySpec };
}

const SHELL: CommandShell<ReadyRequest, Awaited<ReturnType<typeof readyForReview>>, Seams> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: `${USAGE}\n`,
  parse: parseReadyForReviewCliArgs,
  operate: (options, context) => readyForReview(options, context),
  formatError: (error) => {
    const { approvalHandoff, message } = (error ?? {}) as { approvalHandoff?: unknown; message?: string };
    return approvalHandoff
      ? JSON.stringify({ ok: false, error: message, approvalHandoff, recovery: HANDOFF_RECOVERY })
      : TRUST_REFUSAL.formatError(error);
  },
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
