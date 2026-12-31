#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stagePendingReview } from "@dev-loops/core/github/pr-writes";
import { formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildDraftReviewPayload } from "@dev-loops/core/loop/reviewer-loop-state";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell } from "../lib/jq-output.mts";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
const HELP = `Usage: stage-reviewer-draft.mjs --repo <owner/name> --pr <number> --review-file <path> [--local-state-output <path>]
Stage a pending draft review on a GitHub pull request.
Options:
  --repo <owner/name>       GitHub repository slug (required)
  --pr <number>             Pull request number (required)
  --review-file <path>      Path to JSON file containing review payload (required)
  --local-state-output <path>  Path to write local state snapshot (optional)
  --help, -h                Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Argument error, unreadable or invalid review file, refused review text (bare issue/PR id or operator-owned line), gh failure, incomplete draft review answer or unreadable or unwritable local state file
  2   Wrong --jq or --fields selector
`;
interface StageDraftOptions {
  repo?: string;
  pr?: number;
  reviewFile?: string;
  localStateOutput?: string;
  help: boolean;
  jq?: string;
  silent?: boolean;
  fields?: string;
}
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  "review-file": { type: "string" },
  "local-state-output": { type: "string" },
};
export function parseStageDraftCliArgs(argv: readonly string[]): StageDraftOptions {
  const { repo, pr, help, ...rest } = parseCommandArgs<Omit<StageDraftOptions, "pr"> & { pr?: string }>(argv, OPTIONS, null, { flagPattern: /^--/u, positionalLabel: null });
  const options: StageDraftOptions = { repo: undefined, pr: undefined, reviewFile: undefined, localStateOutput: undefined, ...rest, help: false };
  if (help) return { ...options, help };
  options.repo = repo?.trim();
  if (pr !== undefined) options.pr = parsePositiveInteger(pr, "--pr");
  if (!options.repo || !options.pr || !options.reviewFile) {
    throw new Error(
      "Staging a reviewer draft requires --repo <owner/name>, --pr <number>, and --review-file <path>",
    );
  }
  parseRepoSlug(options.repo);
  return options;
}
interface DraftReviewResponse {
  id?: unknown;
  html_url?: unknown;
  _links?: { html?: { href?: unknown } };
  state?: unknown;
  commit_id?: unknown;
}
function parseDraftReviewResponse(response: unknown) {
  // `as`: every field is checked below.
  const payload = response as DraftReviewResponse | null | undefined;
  const reviewId = payload?.id;
  const reviewUrl = typeof payload?.html_url === "string"
    ? payload.html_url
    : (typeof payload?._links?.html?.href === "string" ? payload._links.html.href : null);
  const state = typeof payload?.state === "string" ? payload.state.toUpperCase() : null;
  const commitSha = typeof payload?.commit_id === "string" && payload.commit_id.trim().length > 0
    ? payload.commit_id.trim()
    : null;
  if (!Number.isFinite(reviewId) || !reviewUrl || state !== "PENDING" || !commitSha) {
    throw new Error("Draft review payload from gh did not include id, url, PENDING state, and commit_id");
  }
  return { reviewId, reviewUrl, state, commitSha };
}
type ReviewPayload = ReturnType<typeof buildDraftReviewPayload> & { commit_id: string };
async function postDraftReview({ repo, pr, reviewPayload }: { repo: string; pr: number; reviewPayload: ReviewPayload }, env: NodeJS.ProcessEnv) {
  // ISSUE/PR-ID GUARD (#1731): a staged review body must never emit a raw
  // issue/PR id (fail-closed unless explicitly allowlisted), mirroring the
  // guarded gate-review write helpers.
  guardCommentBodyNoIssuePrIds(reviewPayload?.body, { ref: "staged reviewer-draft review body" });
  for (const comment of reviewPayload?.comments ?? []) {
    guardCommentBodyNoIssuePrIds(comment?.body, { ref: "staged reviewer-draft inline comment" });
  }
  return stagePendingReview({ repo, pr, review: reviewPayload }, { env });
}
async function writeLocalState(pathname: string | undefined, fragment: ReturnType<typeof parseDraftReviewResponse>) {
  if (!pathname) {
    return null;
  }
  let current = {};
  try {
    const text = await readFile(pathname, "utf8");
    const parsed = parseJsonText(text);
    if (parsed && typeof parsed === "object") {
      current = parsed;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const next = {
    ...current,
    draftReviewPrepared: true,
    draftReviewPosted: true,
    draftReviewId: fragment.reviewId,
    draftReviewUrl: fragment.reviewUrl,
    draftReviewCommitSha: fragment.commitSha,
    draftReviewNotificationStatus: "none",
  };
  await mkdir(path.dirname(pathname), { recursive: true });
  await writeFile(pathname, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return pathname;
}
async function operate(options: StageDraftOptions, { env }: CommandContext) {
  // The parser refused a missing one above.
  const { repo, pr, reviewFile } = options as Required<Pick<StageDraftOptions, "repo" | "pr" | "reviewFile">>;
  const rawReview = parseJsonText(await readFile(reviewFile, "utf8"));
  if (!rawReview || typeof rawReview !== "object") {
    throw new Error("--review-file must contain a JSON object");
  }
  const reviewPayload = buildDraftReviewPayload(rawReview);
  if (!reviewPayload.commit_id) {
    throw new Error("Merged review payload must include headSha so the pending review is pinned to a commit");
  }
  const draftReview = parseDraftReviewResponse(await postDraftReview({ repo, pr, reviewPayload: { ...reviewPayload, commit_id: reviewPayload.commit_id } }, env));
  const localStatePath = await writeLocalState(options.localStateOutput, draftReview);
  return {
    ok: true,
    repo,
    pr,
    reviewId: draftReview.reviewId,
    reviewUrl: draftReview.reviewUrl,
    reviewState: draftReview.state,
    commitSha: draftReview.commitSha,
    localStatePath,
  };
}
const SHELL: CommandShell<StageDraftOptions, unknown> = {
  usage: HELP,
  parse: parseStageDraftCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
