#!/usr/bin/env node
/**
 * CLI for submitting the agent's own pending UI review as a COMMENT review.
 *
 * `ui-review-report` stages the pending review and never submits it. This
 * command adds an adjudicated summary on top of the original review body and
 * submits it with the COMMENT event, in two calls: a call without
 * --confirmed-preview writes nothing and prints the composed body with its
 * SHA-256; a call with the matching hash submits and then verifies the
 * resulting review. No other event is ever sent.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue, parsePositiveInteger, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson } from "@dev-loops/core/github/gh";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { flattenPaginatedSlurp, resolveAuthenticatedLogin } from "../github/post-gate-findings.mjs";
import { submitPendingReview } from "../github/_gate-finding-surface.mjs";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";

const GH_TIMEOUT_MS = 60_000;
const HEAD_RE = /^[0-9a-f]{40}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const AUTHOR_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/u;

const USAGE = `Usage:
  ui-review-submit.mjs --pr <n> --head <sha> --review-id <id> --author <login> --summary-file <p> [--repo <slug>] [--confirmed-preview <sha256>] [--out <p>]
Submit the author's own PENDING UI review (staged by ui-review-report) as a COMMENT
review. The submitted body is the summary file, then the original review body in one
<details> block. The inline comments stay as the pending review holds them.
Without --confirmed-preview nothing is written: the output holds previewBody and
previewSha256. Rerun the same command with --confirmed-preview <previewSha256> to submit.
Required:
  --pr <n>              PR number.
  --head <sha>          Exact 40-character PR head the review was staged at.
  --review-id <id>      Pending review id (reviewId from ui-review-report).
  --author <login>      Login that owns the pending review (must be the authenticated login).
  --summary-file <p>    File holding the adjudicated summary (non-empty).
Optional:
  --repo <slug>         Repository slug (auto-detected from the git remote when omitted).
  --confirmed-preview <sha256>  The previewSha256 of the body to submit.
  --out <p>             Also write the result JSON to <p> (no shell redirect).
  -h, --help            Show this help.
Output (stdout, JSON):
  { ok, action: "preview"|"submitted", pr, reviewId, reviewNodeId, reviewUrl, previewBody?, previewSha256?, verified? }
Refusal (stderr, JSON, exit 1):
  { ok: false, error, recovery, reason, observed? }, reason is one of not_pending, head_mismatch, review_head_mismatch, author_mismatch, body_refused, preview_mismatch, verification_failed, comments_unreadable.

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

export function parseUiReviewSubmitCliArgs(argv) {
  const options = { help: false };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      pr: { type: "string" },
      head: { type: "string" },
      "review-id": { type: "string" },
      author: { type: "string" },
      "summary-file": { type: "string" },
      repo: { type: "string" },
      "confirmed-preview": { type: "string" },
      out: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "pr") { options.pr = parsePositiveInteger(requireTokenValue(token, parseError), "--pr", parseError); continue; }
    if (token.name === "review-id") { options.reviewId = parsePositiveInteger(requireTokenValue(token, parseError), "--review-id", parseError); continue; }
    if (token.name === "head") {
      options.head = requireTokenValue(token, parseError);
      if (!HEAD_RE.test(options.head)) throw parseError("--head must be a 40-character lowercase hex SHA");
      continue;
    }
    if (token.name === "author") {
      options.author = requireTokenValue(token, parseError);
      if (!AUTHOR_RE.test(options.author)) throw parseError("--author must be a GitHub login");
      continue;
    }
    if (token.name === "confirmed-preview") {
      options.confirmedPreview = requireTokenValue(token, parseError);
      if (!SHA256_RE.test(options.confirmedPreview)) throw parseError("--confirmed-preview must be a 64-character lowercase hex SHA-256");
      continue;
    }
    if (token.name === "summary-file") { options.summaryFile = requireTokenValue(token, parseError, { flagPattern: /^-/u }); continue; }
    if (token.name === "repo") { options.repo = requireTokenValue(token, parseError); continue; }
    if (token.name === "out") { options.out = requireTokenValue(token, parseError); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  for (const [key, flag] of [["pr", "--pr"], ["head", "--head"], ["reviewId", "--review-id"], ["author", "--author"], ["summaryFile", "--summary-file"]]) {
    if (options[key] === undefined) throw parseError(`Missing required ${flag}`);
  }
  return options;
}

/** A refusal carries a stable `reason`, the one next step in `recovery` and optional `observed` values. */
function refuse(reason, message, recovery, observed) {
  return Object.assign(new Error(message), { reason, recovery, ...(observed ? { observed } : {}) });
}

/** The shared CLI error envelope plus the refusal `reason` and `observed` values. */
export function renderError(error) {
  const payload = JSON.parse(formatCliError(error));
  if (typeof error?.reason === "string") payload.reason = error.reason;
  if (error?.observed) payload.observed = error.observed;
  return JSON.stringify(payload);
}

const lf = (text) => text.replace(/\r\n/gu, "\n");

export function composeBody(summary, reviewBody) {
  return `${summary.trim()}\n\n<details><summary>UI review report</summary>\n\n${reviewBody}\n\n</details>`;
}

export const previewHash = ({ reviewId, head, body }) =>
  createHash("sha256").update(`COMMENT\n${reviewId}\n${head}\n${body}`).digest("hex");

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, runChild = defaultRunChild } = {},
) {
  const options = parseUiReviewSubmitCliArgs(argv);
  if (options.help) { stdout.write(`${USAGE}\n`); return; }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr }) ?? preflightJqFilter(options.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  let summary;
  try {
    summary = readFileSync(options.summaryFile, "utf8");
  } catch (error) {
    throw parseError(`--summary-file is not readable: ${error.message}`);
  }
  if (summary.trim().length === 0) throw parseError("--summary-file is empty");

  const rawRepo = options.repo || detectRepoSlug(process.cwd());
  if (!rawRepo) throw parseError("Repo auto-detection failed. Set origin remote or use --repo.");
  const repo = normalizeRepoSlug(rawRepo, { errorMessage: "--repo must match <owner/name>" });

  // Every gh child, including the ones the shared helpers spawn, runs under one timeout.
  const run = (command, args, childEnv, stdin, opts) => runChild(command, args, childEnv, stdin, { ...opts, timeoutMs: GH_TIMEOUT_MS });
  const gh = { env, ghCommand: "gh", runChild: run, timeoutMs: GH_TIMEOUT_MS };
  const reviewPath = `repos/${repo}/pulls/${options.pr}/reviews/${options.reviewId}`;
  const readReview = async () => {
    const review = await ghJson(["api", reviewPath], gh);
    const raw = await ghJson(["api", "--paginate", "--slurp", `${reviewPath}/comments?per_page=100`], gh);
    if (!Array.isArray(raw)) {
      throw refuse("comments_unreadable", `The inline comments of review ${options.reviewId} came back as ${typeof raw}, not a list of pages.`,
        `Open ${review?.html_url ?? `https://github.com/${repo}/pull/${options.pr}`} and check the review, then rerun the same command.`);
    }
    return { review, comments: flattenPaginatedSlurp(raw) };
  };

  // A pending review is visible only to its author, so check the account before any review read: another account would get a 404.
  const ownSession = "Run ui-review-submit from the session of the account that staged the review, with --author set to that login.";
  // GitHub logins are case-insensitive.
  const sameLogin = (a) => typeof a === "string" && a.toLowerCase() === options.author.toLowerCase();
  const login = await resolveAuthenticatedLogin(gh);
  if (!sameLogin(login)) {
    throw refuse("author_mismatch", `Authenticated login (${login}) differs from --author (${options.author}).`, ownSession, { authenticatedLogin: login });
  }

  const { review, comments } = await readReview();
  const reviewUrl = typeof review?.html_url === "string" && review.html_url.length > 0 ? review.html_url : `https://github.com/${repo}/pull/${options.pr}`;

  // A submit moves the review out of PENDING, so a rerun after a submit lands here and needs no receipt.
  if (review?.state !== "PENDING") {
    throw refuse("not_pending", `Review ${options.reviewId} is ${review?.state ?? "in an unknown state"}, not PENDING.`,
      `Open ${reviewUrl}. If this is your review, it is already submitted and must not be rerun. Otherwise check --review-id.`,
      { state: review?.state ?? null, reviewAuthor: review?.user?.login ?? null });
  }
  const livePr = await ghJson(["api", `repos/${repo}/pulls/${options.pr}`], gh);
  const liveHead = livePr?.head?.sha;
  const restage = `rerun the drive, diagnose and report stages (\`loop ui-review-report\` with its --diagnose-result and --html-output) at the current head, then rerun ui-review-submit with the new reviewId and head`;
  const freshReport = `Open ${reviewUrl} and discard the stale pending review (GitHub allows one pending review per user per PR), ${restage}.`;
  if (liveHead !== options.head) {
    const atLiveHead = liveHead && review.commit_id === liveHead;
    const recovery = atLiveHead ? `The pending review ${reviewUrl} is already at the live head, so keep it and rerun ui-review-submit with --head ${liveHead}. To submit a new report in place of the staged one, ${freshReport[0].toLowerCase()}${freshReport.slice(1)}` : freshReport;
    throw refuse("head_mismatch", `Live PR head (${liveHead ?? "unknown"}) differs from --head (${options.head}).`, recovery, { liveHead: liveHead ?? null });
  }
  if (review.commit_id !== options.head) {
    throw refuse("review_head_mismatch", `Review commit_id (${review.commit_id ?? "unknown"}) differs from --head (${options.head}).`, freshReport, { reviewCommitId: review.commit_id ?? null });
  }
  if (!sameLogin(review.user?.login)) {
    throw refuse("author_mismatch", `Review author (${review.user?.login ?? "unknown"}) differs from --author (${options.author}).`, ownSession, { reviewAuthor: review.user?.login ?? null });
  }

  const guard = (text, recovery) => {
    try {
      guardCommentBodyNoIssuePrIds(text, { ref: "ui review submit body" });
    } catch (error) {
      throw Object.assign(error, { reason: "body_refused", recovery });
    }
  };
  guard(summary, "Remove the refused line or id from the summary file, then rerun without --confirmed-preview.");
  const body = composeBody(summary, typeof review.body === "string" ? review.body : "");
  guard(body, `The summary is clean, so the refused line comes from the original report body of review ${options.reviewId}. Open ${reviewUrl} and discard the stale pending review, then ${restage}.`);
  const previewSha256 = previewHash({ reviewId: options.reviewId, head: options.head, body });
  const base = { ok: true, pr: options.pr, reviewId: options.reviewId, reviewNodeId: review.node_id, reviewUrl };

  let result;
  if (options.confirmedPreview === undefined) {
    result = { ...base, action: "preview", previewBody: body, previewSha256 };
  } else {
    if (options.confirmedPreview !== previewSha256) {
      throw refuse("preview_mismatch", "--confirmed-preview does not match the body composed from the live review.",
        "Rerun the same command without --confirmed-preview, read the new previewBody and use its previewSha256.", { previewSha256 });
    }
    try {
      await submitPendingReview({ repo, pr: options.pr, reviewId: options.reviewId, event: "COMMENT", body }, gh);
    } catch (error) {
      throw Object.assign(error, { recovery: `The submit may have succeeded before it failed. Open ${reviewUrl} and check the review state before any rerun.` });
    }
    const after = await readReview();
    const observed = {
      state: after.review?.state ?? null,
      commitId: after.review?.commit_id ?? null,
      bodyMatches: lf(after.review?.body ?? "").trim() === lf(body).trim(),
      inlineComments: after.comments.length,
    };
    if (observed.state !== "COMMENTED" || observed.commitId !== options.head || !observed.bodyMatches || observed.inlineComments !== comments.length) {
      throw refuse("verification_failed", `The submitted review does not match the previewed review (expected ${comments.length} inline comments).`,
        `Open ${reviewUrl}: the review is submitted and must be inspected, not rerun.`, observed);
    }
    result = { ...base, action: "submitted", verified: observed };
  }
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr, ok: result.ok, out: options.out });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseUiReviewSubmitCliArgs(process.argv.slice(2)).help);
  runCli().catch((error) => {
    process.stderr.write(`${renderError(error)}\n`);
    process.exitCode = 1;
  });
}
