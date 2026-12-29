#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { stagePendingReview } from "@dev-loops/core/github/pr-writes";
import { formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseArgs } from "node:util";
import { parsePositiveInteger, requireTokenValue } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildDraftReviewPayload } from "@dev-loops/core/loop/reviewer-loop-state";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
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
  1   Error
  2   Invalid --jq filter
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
export function parseStageDraftCliArgs(argv: readonly string[]): StageDraftOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "review-file": { type: "string" },
      "local-state-output": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: StageDraftOptions = {
    repo: undefined,
    pr: undefined,
    reviewFile: undefined,
    localStateOutput: undefined,
    help: false,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw new Error(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePositiveInteger(requireTokenValue(token), "--pr");
      continue;
    }
    if (token.name === "review-file") {
      options.reviewFile = requireTokenValue(token);
      continue;
    }
    if (token.name === "local-state-output") {
      options.localStateOutput = requireTokenValue(token);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t))) continue;
    throw new Error(`Unknown argument: ${token.rawName}`);
  }
  if (!options.repo || !options.pr || !options.reviewFile) {
    throw new Error(
      "Staging a reviewer draft requires --repo <owner/name>, --pr <number>, and --review-file <path>",
    );
  }
  parseRepoSlug(options.repo);
  return options;
}
function parseDraftReviewResponse(payload: any) {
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
async function postDraftReview({ repo, pr, reviewPayload }: { repo: string; pr: number; reviewPayload: any }, env: NodeJS.ProcessEnv) {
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
  } catch (error: any) {
    if (error && error.code !== "ENOENT") {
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
export async function runCli(
  argv: string[] = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
  }: { stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream; env?: NodeJS.ProcessEnv } = {},
) {
  const options = parseStageDraftCliArgs(argv);
  if (options.help) {
    stdout.write(HELP);
    return;
  }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr }) ?? preflightJqFilter(options.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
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
  const draftReview = parseDraftReviewResponse(await postDraftReview({ repo, pr, reviewPayload }, env));
  const localStatePath = await writeLocalState(options.localStateOutput, draftReview);
  process.exitCode = emitResult({
    ok: true,
    repo,
    pr,
    reviewId: draftReview.reviewId,
    reviewUrl: draftReview.reviewUrl,
    reviewState: draftReview.state,
    commitSha: draftReview.commitSha,
    localStatePath,
  }, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}
if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
