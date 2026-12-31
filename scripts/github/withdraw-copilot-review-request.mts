#!/usr/bin/env node
// Escape hatch for a deadlock the review loop cannot resolve on its own
// (#1502): a Copilot review was requested on a head that ALREADY carries
// Copilot's own clean submitted review. Copilot does not re-engage a change it
// effectively approved, so the request sits pending indefinitely. BELOW the
// round cap that is a deadlock: the loop stays `waiting_for_copilot_review` and
// `pre_approval_gate` cannot post. At the cap it is not — the interpreter
// already emits `round_cap_clean_fallback` and the gate is allowed with the
// request still pending, so withdrawing there changes nothing about the gate.
//
// Withdrawing the request removes a signal that will never arrive and lets the
// loop re-evaluate on the evidence it already has. The path that then opens the
// gate is same-head clean convergence: a Copilot review SUBMITTED on the current
// head, zero unresolved and zero actionable threads, and strictly green CI
// (`crediblyGreen` stays blocked). Those checks are unchanged and unrelaxed:
// the withdrawal removes a pending signal, it does not satisfy any of them. A
// PR still short of that evidence stays blocked afterwards, and the one PR this
// moves is the one whose evidence was already complete.
//
// It is NOT a general unsticker. At the round cap with clean threads and green
// CI the loop already routes to `round_cap_clean_fallback` with the request
// still pending, so the gate is not blocked; the guards would still pass and a
// real withdrawal would occur, but it buys nothing. With non-green CI
// the gate stays blocked either way. The case it fixes is the forced re-request
// on a head that already carries a clean submitted review.
//
// AT-CAP MERGE WAIT: one at-cap shape still waits, at merge rather than at the
// gate. The current head has its own clean review, a later converged Copilot
// review sits on an earlier commit, and a request is outstanding. A converged
// review needs no outstanding request (ADR 0090), so merge-pr refuses with
// `copilot_convergence` until Copilot delivers the outstanding review or this
// withdrawal clears the request. The head's pre_approval_gate evidence stays
// valid while it waits.
//
// It is deliberately NOT automatic. "Copilot will not re-engage this" is a
// human judgement about a model's behavior, so it stays an explicit, audited
// operator action rather than an inference the loop makes about its own gate.
//
// HEAD-ADVANCED CASE (#1441): a sibling shape of the same deadlock — the loop
// converged, the round's threads were reply-resolved on a NEW head, so
// `copilotReviewOnCurrentHead` is false. Below the round cap, withdrawing here
// alone would just make the loop re-request Copilot on that new head and strand
// again the same way, since Copilot still will not re-engage a change it
// already effectively approved. This is eligible ONLY when the delta since
// Copilot's last SUBMITTED review is provably a pure doc/prose bump, per the
// raw-delta classifyDeltaSinceLastReview in _copilot-convergence-carry.mjs.
// That check is stricter than the base-relative resolveConvergenceCarry the
// suppression decisions use: it skips the base-relative reduction, so an
// integrate-only base move that the carry predicate accepts still refuses here.
// Any code/test/config/CI or unclassifiable delta, a non-linear advance, or an
// unavailable compare REFUSES exactly like the round-cap check does — this tool
// never widens what counts as "provably docs-only". Before the removal it writes
// an operator-authorized suppression marker (scripts/loop/_post-convergence-
// review-suppression.mjs), scoped to this EXACT head, so request-copilot-
// review.mjs recognizes the same head as already-settled instead of
// re-requesting — reusing the existing post-convergence suppression status
// (`suppressed_post_convergence`) rather than inventing a parallel mechanism. Any further push
// invalidates the marker (new head no longer matches). A request that is still there, after a
// failed removal too, deletes the marker; a "not readable" read-back keeps it.
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseCommandArgs, type OptionSpec } from "@dev-loops/core/cli/primitives";
// SUBMITTED_REVIEW_STATES is shared with the loop-state reader on purpose:
// whitelisting (not `!== "PENDING"`) fails a missing, null, lowercase or
// newly-invented state closed, and one copy cannot drift from the gate's.
import { isCopilotErrorReview, SUBMITTED_REVIEW_STATES } from "@dev-loops/core/github/copilot-helpers";
import { isSanctionedCopilotReviewerLogin } from "@dev-loops/core/github/comment-trust";
import { parseReviewThreads } from "@dev-loops/core/github/review-threads";
import { fetchGithubReviewThreadsPayload } from "./capture-review-threads.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { readPrGateFacts } from "@dev-loops/core/github/pr-reads";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadDevLoopConfigStrict, resolveClassifyRules } from "@dev-loops/core/config";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { classifyDeltaSinceLastReview, getLastCopilotReviewHeadSha } from "../loop/_copilot-convergence-carry.mts";
import { writeSuppressionMarker } from "../loop/_post-convergence-review-suppression.mts";
import { fetchCopilotRequested, withdrawCopilotRequest } from "../loop/_copilot-review-request-status.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL }from "./_comment-trust-config.mts";
import { scriptCommand, shellWord } from "../lib/timeout-flag.mts";

const USAGE = `Usage: withdraw-copilot-review-request.mjs --repo <owner/name> --pr <number> [--reason <text>]

Withdraw a STRANDED Copilot review request so the loop can re-evaluate on the
evidence it already has. For the case where Copilot was asked to re-review a
head that already carries its clean submitted review, declined to engage, and
left the pre_approval_gate unable to post.

Withdraws only when ALL of these hold (each is what makes the withdrawal safe;
the last two REFUSE with exit 1, while no pending request is an exit-0 no-op):
  - a Copilot review request is actually pending
  - Copilot has already SUBMITTED a review on this PR (a real prior review to
    fall back on — never used to skip a first review)
  - no unresolved review threads remain

If that submitted review is on the CURRENT head, withdrawing is all that is
needed — same-head clean convergence opens the gate.

If the head has since ADVANCED past that review (#1441), withdrawing ALSO
requires the delta since Copilot's last submitted review to be provably a pure
doc/prose bump (the same fail-closed classifier request-copilot-review.mjs
already trusts at the round cap). A code/test/config/CI or unclassifiable
delta, a non-linear advance, or an unavailable compare REFUSES — withdrawing
there would just make the loop re-request Copilot and strand again. Before the
removal this writes an operator-authorized suppression marker scoped to that exact
head, so request-copilot-review.mjs recognizes it as already-settled instead of
re-requesting; any further push invalidates the marker. When the request is still
there afterwards, the marker is deleted. When it is not readable, the marker
stays.

Options:
  --repo <owner/name>     Required.
  --pr <number>           Required.
  --reason <text>         Recorded in the output for the audit trail.
  --dry-run               Report what would happen; withdraw nothing.
  --help, -h              Show this help.

Verification:
  After removing the reviewer, the requested-reviewers read is retried on a
  fixed backoff (~30s total) before declaring failure, because that read is
  eventually consistent and can briefly still show the request as pending
  right after a genuinely successful removal. The removal itself is issued
  exactly once and never re-issued per probe.

Output (stdout, JSON):
  { ok, withdrawn, status: "withdrawn"|"refused"|"not-requested"|"dry-run", reason,
    operatorReason?, headAdvanced?, markerPath? }
  markerPath is present only on a head-advanced "withdrawn" result: the
  resolved absolute path of the suppression marker just written, so the
  operator can confirm it landed where request-copilot-review.mjs and
  detect-pr-gate-coordination-state.mjs will look for it.

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — withdrawn, or a no-op because nothing was pending
  1 — usage/argument error, GitHub failure, or a refusal (the guards did not hold)
  2 — invalid --jq filter
  3 — Comment trust config refused (stderr JSON with a state field)
`.trim();

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  reason: { type: "string" },
  "dry-run": { type: "boolean", inline: "ignore" },
};

interface Args extends OutputOptions { repo: string; pr: number; reason?: string; dryRun?: boolean }
interface Seams { runChild?: typeof defaultRunChild; checkpointDir?: string; delayImpl?: (ms: number) => Promise<unknown>; repoRoot?: string }
interface MainDeps extends Seams { env?: NodeJS.ProcessEnv }
interface Result {
  ok: boolean;
  withdrawn: boolean;
  status: "withdrawn" | "refused" | "not-requested" | "dry-run";
  reason: string;
  operatorReason?: string | null;
  headAdvanced?: boolean;
  markerPath?: string;
}

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
  const parsed = parseCommandArgs<OutputOptions & { repo?: string; pr?: string; reason?: string; dryRun?: boolean }>(argv, OPTIONS, parseError);
  const args = { dryRun: false, ...parsed, pr: parsed.pr === undefined || parsed.help ? undefined : parsePrNumber(parsed.pr, parseError) };
  if (!args.help) {
    if (!args.repo) throw parseError("--repo is required");
    if (args.pr === undefined) throw parseError("--pr is required");
    try {
      parseRepoSlug(args.repo);
    } catch (err) {
      throw parseError(err instanceof Error ? err.message : String(err));
    }
  }
  // cast: a help run reads no repository and no PR number; every other run has both after the checks above.
  return args as Args;
}

// The shared helper's recovery names no caller; name this script here.
async function fetchRequestedWithRecovery(args: Args, opts: { env: NodeJS.ProcessEnv; runChild: typeof defaultRunChild }) {
  try {
    return await fetchCopilotRequested(args, opts);
  } catch (error) {
    if (error instanceof Error && "recovery" in error && typeof error.recovery === "string") {
      error.recovery = error.recovery.replace(/^re-run this command/, "re-run withdraw-copilot-review-request.mjs");
    }
    throw error;
  }
}

async function collectState(args: Args, { env, runChild }: { env: NodeJS.ProcessEnv; runChild: typeof defaultRunChild }) {
  const copilotRequested = await fetchRequestedWithRecovery(args, { env, runChild });

  const pr = await readPrGateFacts({ repo: args.repo, pr: args.pr, fields: ["headRefOid", "reviews"] }, { env, runChild });
  const reviews = Array.isArray(pr?.reviews) ? pr.reviews : [];
  const submittedCopilotReviews = reviews.filter(
    (review: any) => isSanctionedCopilotReviewerLogin(review?.author?.login)
      && SUBMITTED_REVIEW_STATES.has(String(review?.state ?? "").toUpperCase())
      && !isCopilotErrorReview(review),
  );
  const submittedCopilotReview = submittedCopilotReviews.length > 0;
  const currentHeadSha = typeof pr?.headRefOid === "string" && pr.headRefOid.trim().length > 0
    ? pr.headRefOid.trim()
    : null;
  // Tolerate both GraphQL commit.oid and REST commit_id shapes, mirroring
  // getLastCopilotReviewHeadSha in _copilot-convergence-carry.mjs.
  const hasSubmittedReviewOnCurrentHead = currentHeadSha !== null
    && submittedCopilotReviews.some((review: any) => {
      const sha = review?.commit?.oid ?? review?.commit_id;
      return typeof sha === "string" && sha.trim() === currentHeadSha;
    });

  // Threads come from GraphQL, not `gh pr view --json`: there is no
  // `reviewThreads` JSON field. The shared reader returns every page.
  // parseReviewThreads normalizes the connection shape and counts a missing
  // isResolved as unresolved, so an unfamiliar payload refuses rather than
  // reading as clean.
  const threads = await fetchGithubReviewThreadsPayload({ repo: args.repo, pr: args.pr }, { env, runChild });
  const unresolvedThreadCount = parseReviewThreads(threads).summary.unresolvedThreads;

  return {
    copilotRequested,
    submittedCopilotReview,
    unresolvedThreadCount,
    currentHeadSha,
    hasSubmittedReviewOnCurrentHead,
    prData: pr,
  };
}

async function main(args: Args, { env = process.env, runChild = defaultRunChild, checkpointDir, delayImpl = delay, repoRoot = process.cwd() }: MainDeps = {}): Promise<Result> {
  // Loaded before any write, so a broken file refuses on the current-head path too.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const state = await collectState(args, { env, runChild });

  if (!state.copilotRequested) {
    return { ok: true, withdrawn: false, status: "not-requested", reason: "No Copilot review request is pending; nothing to withdraw." };
  }
  if (!state.submittedCopilotReview) {
    return {
      ok: false,
      withdrawn: false,
      status: "refused",
      reason: "Copilot has not submitted any review on this PR, so there is no prior review to fall back on. Withdrawing here would skip the first review entirely.",
    };
  }
  if (state.unresolvedThreadCount > 0) {
    return {
      ok: false,
      withdrawn: false,
      status: "refused",
      reason: `${state.unresolvedThreadCount} unresolved review thread(s) remain; resolve them before withdrawing a review request.`,
    };
  }

  // Head-advanced case (#1441): Copilot's submitted review is NOT on the
  // current head. Withdrawing alone would just let the loop re-request Copilot
  // on this new head and strand again the same way — eligible only when the
  // delta since that review is provably a pure doc/prose bump (the review's own
  // thread resolutions, not new reviewable content). Fails closed exactly like
  // the round-cap classifier: any code/test/config/CI or unclassifiable file, a
  // non-linear advance, or an unavailable compare refuses instead of widening
  // what counts as "provably docs-only".
  const headAdvanced = !state.hasSubmittedReviewOnCurrentHead;
  let deltaClassification = null;
  let lastReviewedHeadSha: string | null = null;
  if (headAdvanced) {
    lastReviewedHeadSha = getLastCopilotReviewHeadSha(state.prData);
    if (!state.currentHeadSha || !lastReviewedHeadSha) {
      return {
        ok: false,
        withdrawn: false,
        status: "refused",
        reason: "The head has advanced past Copilot's last submitted review, but commit SHA data is unavailable, so the delta since that review could not be evaluated.",
      };
    }
    deltaClassification = await classifyDeltaSinceLastReview(
      { repo: args.repo, base: lastReviewedHeadSha, head: state.currentHeadSha, rules: resolveClassifyRules(config) },
      { env, runChild },
    );
    if (!deltaClassification.carryForward) {
      return {
        ok: false,
        withdrawn: false,
        status: "refused",
        reason: `The head has advanced past Copilot's last submitted review, and the delta since then is not provably a pure doc/prose bump (${deltaClassification.reason}); withdrawing here would just make the loop re-request Copilot and strand again.`,
      };
    }
  }

  if (args.dryRun) {
    return {
      ok: true,
      withdrawn: false,
      status: "dry-run",
      reason: "Guards hold; the request would be withdrawn.",
      operatorReason: args.reason ?? null,
      ...(headAdvanced ? { headAdvanced: true } : {}),
    };
  }

  // Record the operator-authorized suppression marker (see the header comment) BEFORE the removal:
  // after a "not readable" read-back the rerun finds no request and cannot write it any more. A head-advanced
  // run that reaches this point has a classification; the refusals above return early.
  const markerPath = deltaClassification
    ? (await writeSuppressionMarker(
      {
        repo: args.repo,
        pr: args.pr,
        headSha: state.currentHeadSha,
        lastReviewedHeadSha,
        reason: deltaClassification.reason,
        operatorReason: args.reason ?? null,
      },
      { checkpointDir },
    )).filePath
    : undefined;

  // An escape hatch whose whole job is unsticking a deadlock must never report a withdrawal it did
  // not perform, so the shared operation reads the request back.
  const rerun = [scriptCommand(import.meta.url), "--repo", args.repo, "--pr", args.pr, ...(args.reason === undefined ? [] : [`--reason=${shellWord(args.reason)}`])].join(" ");
  try {
    await withdrawCopilotRequest(args, { env, runChild, delayImpl, rerun });
  } catch (error) {
    // Only "not readable" keeps the marker: every other failure saw the request still listed.
    if (markerPath && !(error as { requestUnreadable?: boolean }).requestUnreadable) await rm(markerPath, { force: true });
    throw error;
  }

  if (deltaClassification) {
    return {
      ok: true,
      withdrawn: true,
      status: "withdrawn",
      headAdvanced: true,
      reason: `Stranded Copilot review request withdrawn on a head that has advanced past Copilot's last submitted review; the delta since that review is a provable pure doc/prose bump (${deltaClassification.reason}), so the prior converged Copilot review still stands. A suppression marker was recorded for this exact head so the loop will not re-request and re-strand.`,
      operatorReason: args.reason ?? null,
      markerPath,
    };
  }

  return {
    ok: true,
    withdrawn: true,
    status: "withdrawn",
    reason: "Stranded Copilot review request withdrawn; the loop re-evaluates without a pending review it will never receive.",
    operatorReason: args.reason ?? null,
  };
}

const SHELL: CommandShell<Args, Result, Seams> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (args, { env, runChild, checkpointDir, delayImpl, repoRoot }) => main(args, { env, runChild, checkpointDir, delayImpl, repoRoot }),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, parseCliArgs, runCli };
