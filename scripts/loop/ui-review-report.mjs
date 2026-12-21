#!/usr/bin/env node
/**
 * CLI wrapper for the ui_review report stage (Stage 4, terminal reporting).
 *
 * Reads the Stage-3 diagnose output, builds the self-contained CSP-safe HTML
 * artifact + the pending draft-review input + the harness-aware hosting
 * directive via the pure core (packages/core/src/loop/ui-review-report.mjs),
 * then posts the head-pinned PENDING review by invoking the shared poster
 * (scripts/github/stage-reviewer-draft.mjs). The review always stays pending;
 * the severity->event decision is emitted as guidance — submitting is a separate
 * authorized action this stage never performs.
 *
 * Thin adapter: the diagnose read, the live-head reuse (loop info), the
 * screenshot read + base64 inline, the HTML write, and the poster spawn are the
 * only IO. Every mapping/policy/cap decision lives in core.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { booleanFlagValue, requireTokenValue, parsePositiveInteger, runChild, shellQuote } from "../_cli-primitives.mjs";
import { loadLoopInfo, readResultJson } from "./ui-review-diagnose.mjs";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  buildArtifactHtml,
  buildReviewInput,
  decideHosting,
  severityToEvent,
  ARTIFACT_MAX_SCREENSHOT_BYTES,
} from "@dev-loops/core/loop/ui-review-report";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STAGE_REVIEWER_DRAFT_SCRIPT = path.join(HERE, "..", "github", "stage-reviewer-draft.mjs");

const MIME_BY_EXT = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

const USAGE = `Usage:
  ui-review-report.mjs --pr <n> --diagnose-result <p> --html-output <p> [--repo <slug>] [--out <p>] [options]
Publish a self-contained screenshot/findings artifact and post a head-pinned PENDING
PR review with inline comments on the exact Stage-3 diff anchors (Stage 4 of ui_review).
Required:
  --pr <n>              PR number (also used to reuse live head via loop info).
  --diagnose-result <p> Path to the Stage-3 diagnose JSON (its findings + pr.headSha).
  --html-output <p>     Path to write the self-contained HTML artifact.
Optional:
  --repo <slug>         Repository slug (auto-detected from the git remote when omitted).
  --review-file <p>     Path to write the poster's review-file input (default: alongside --html-output).
  --submit-authorized   Record the severity->event decision as authorized (never auto-submits; submit with loop ui-review-submit).
  --hosted-url <url>    A real hosted artifact URL to link in the review body (when known).
  --dry-run             Build + write the artifact and emit the directive, but do NOT post.
  --out <p>             Also write the result JSON to <p> (pass it to the next stage; no shell redirect).
  -h, --help            Show this help.
Output (stdout, JSON):
  { ok, pr, htmlPath, reviewFile, hosting:{hosting,publishable,...}, policy:{event,blocking,severity},
    review:{reviewId,reviewUrl,commitSha}|null, caps:[...], error?, recovery? }
  error and recovery are set only when ok is false: the pending-review staging failed
  (review is null, exit 1). The artifacts stay on disk. Follow recovery.

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

export function parseUiReviewReportCliArgs(argv) {
  const options = {
    help: false, pr: undefined, diagnoseResult: undefined, htmlOutput: undefined,
    repo: undefined, reviewFile: undefined, submitAuthorized: false, hostedUrl: undefined, dryRun: false,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      pr: { type: "string" },
      "diagnose-result": { type: "string" },
      "html-output": { type: "string" },
      repo: { type: "string" },
      "review-file": { type: "string" },
      "submit-authorized": { type: "boolean" },
      "hosted-url": { type: "string" },
      "dry-run": { type: "boolean" },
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
    if (token.name === "diagnose-result") { options.diagnoseResult = requireTokenValue(token, parseError, { flagPattern: /^-/u }); continue; }
    if (token.name === "html-output") { options.htmlOutput = requireTokenValue(token, parseError, { flagPattern: /^-/u }); continue; }
    if (token.name === "repo") { options.repo = requireTokenValue(token, parseError); continue; }
    if (token.name === "review-file") { options.reviewFile = requireTokenValue(token, parseError, { flagPattern: /^-/u }); continue; }
    if (token.name === "submit-authorized") { options.submitAuthorized = booleanFlagValue(token.value); continue; }
    if (token.name === "hosted-url") { options.hostedUrl = requireTokenValue(token, parseError); continue; }
    if (token.name === "dry-run") { options.dryRun = booleanFlagValue(token.value); continue; }
    if (token.name === "out") { options.out = requireTokenValue(token, parseError); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.pr === undefined) throw parseError("Missing required --pr");
  if (!options.diagnoseResult) throw parseError("Missing required --diagnose-result");
  if (!options.htmlOutput) throw parseError("Missing required --html-output");
  return options;
}

/** Reuse the live head SHA from `loop info --pr` (never an ad-hoc re-fetch), so
 * the report can detect the head advancing since diagnose and fail closed. */
function loadLiveHeadSha(pr, repo, cwd) {
  const sha = loadLoopInfo(pr, repo, cwd)?.pr?.headRefOid;
  return typeof sha === "string" && sha.trim().length > 0 ? sha.trim() : null;
}

/** Read the shared reproduced-evidence screenshot (Stage 3 surfaces one shared
 * ref across findings) and inline it as a data URI. Bounded: an oversized or
 * unreadable screenshot is skipped with a logged cap, never fatal.
 *
 * The artifact cap (ARTIFACT_MAX_SCREENSHOT_BYTES) bounds the INLINED data-URI
 * length, not the raw file. Base64 expands ~4/3 plus the `data:<mime>;base64,`
 * prefix, so we derive the largest raw file size whose data URI still fits that
 * budget and omit oversize files here — before the wasted read+encode that
 * buildArtifactHtml would only drop again. Both layers then apply one limit. */
export function loadScreenshot(findings, caps) {
  const withEvidence = findings.find((f) => f?.evidence?.screenshotPath);
  const p = withEvidence?.evidence?.screenshotPath;
  return p ? loadScreenshotFile(p, caps, "evidence") : null;
}

/** Load one named-state screenshot per entry (same size cap); failures push a cap, never throw. */
export function loadStateScreenshots(states, caps) {
  return (Array.isArray(states) ? states : [])
    .map((s) => {
      const shot = typeof s?.screenshotPath === "string" ? loadScreenshotFile(s.screenshotPath, caps, "state") : null;
      return shot ? { flow: s.flow ?? null, step: s.step ?? null, ...shot } : null;
    })
    .filter(Boolean);
}

function loadScreenshotFile(p, caps, label) {
  let size;
  try {
    size = statSync(p).size;
  } catch {
    caps.push(`artifact: ${label} screenshot not readable, omitted: ${p}`);
    return null;
  }
  const mime = MIME_BY_EXT[path.extname(p).toLowerCase()] ?? "image/png";
  const prefixLen = `data:${mime};base64,`.length;
  // Largest raw byte count whose base64 data URI stays within the budget:
  // dataUri.length = prefixLen + 4*ceil(size/3) <= ARTIFACT_MAX_SCREENSHOT_BYTES.
  const maxRawBytes = 3 * Math.floor((ARTIFACT_MAX_SCREENSHOT_BYTES - prefixLen) / 4);
  if (size > maxRawBytes) {
    caps.push(`artifact: ${label} screenshot omitted (${size} raw bytes exceed the ${ARTIFACT_MAX_SCREENSHOT_BYTES}-byte data-URI cap): ${p}`);
    return null;
  }
  let bytes;
  try {
    bytes = readFileSync(p);
  } catch {
    caps.push(`artifact: ${label} screenshot not readable, omitted: ${p}`);
    return null;
  }
  return { path: p, dataUri: `data:${mime};base64,${bytes.toString("base64")}` };
}

/** Post the head-pinned PENDING review via the shared poster and return its
 * parsed result. The poster asserts state === PENDING and pins to commit_id. */
function postPendingReview({ repo, pr, reviewFile, cwd }) {
  const raw = execFileSync(process.execPath, [STAGE_REVIEWER_DRAFT_SCRIPT, "--repo", repo, "--pr", String(pr), "--review-file", reviewFile], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(raw);
  return { reviewId: parsed.reviewId ?? null, reviewUrl: parsed.reviewUrl ?? null, commitSha: parsed.commitSha ?? null };
}

/** Publish the self-contained HTML as a secret GitHub Gist and return its URL +
 * id. This is the GitHub-native, harness-agnostic hosting default off-Claude: a
 * real per-run URL with zero repo pollution, deletable by Stage-5 teardown (which
 * consumes the recorded id). A gist renders HTML as source, so the raw file URL
 * is the plain-text/download view. Fails closed: a non-zero gh exit or missing
 * URL throws — the caller states the reason and never links a fake URL. */
export async function publishGist({ htmlPath, pr, run = runChild, ghCommand = "gh", env = process.env }) {
  const desc = `UI review findings — PR #${pr} (self-contained HTML; renders as source on GitHub Gist)`;
  const result = await run(ghCommand, ["gist", "create", htmlPath, "--desc", desc], env);
  if (result.code !== 0) {
    throw new Error(`gh gist create failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }
  const url = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop() ?? null;
  if (url === null || !/^https?:\/\//u.test(url)) {
    throw new Error(`gh gist create did not return a gist URL (got: ${result.stdout.trim() || "<empty>"})`);
  }
  const id = url.split("/").filter((seg) => seg.length > 0).pop() ?? null;
  return { url, id, rawUrl: `${url}/raw` };
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, run = runChild, loadLiveHead = loadLiveHeadSha, postReview = postPendingReview } = {},
) {
  const options = parseUiReviewReportCliArgs(argv);
  if (options.help) { stdout.write(`${USAGE}\n`); return; }

  const cwd = process.cwd();
  const rawRepo = options.repo || detectRepoSlug(cwd);
  if (!rawRepo) throw parseError("Repo auto-detection failed. Set origin remote or use --repo.");
  const repo = normalizeRepoSlug(rawRepo, { errorMessage: "--repo must match <owner/name>" });

  const diagnose = readResultJson(options.diagnoseResult, parseError);
  const findings = Array.isArray(diagnose.findings) ? diagnose.findings : [];
  const counts = diagnose.counts ?? { total: findings.length, anchorable: 0, nonAnchorable: 0 };
  const diagnosedHeadSha = diagnose?.pr?.headSha ?? null;

  // Head pinning: the inline anchors bind to the reviewed commit. Fail closed
  // when the diagnose head is missing or the live head has advanced since.
  const liveHeadSha = loadLiveHead(options.pr, repo, cwd);
  if (!diagnosedHeadSha) {
    throw parseError("Stage-3 diagnose output has no pr.headSha; cannot head-pin the review. Failing closed.");
  }
  if (!liveHeadSha) {
    throw parseError(`Live PR head is unknown; cannot confirm the diagnosed head (${diagnosedHeadSha}). Failing closed. Re-run the report once \`loop info --pr ${options.pr}\` returns the head.`);
  }
  if (liveHeadSha !== diagnosedHeadSha) {
    throw parseError(`Live PR head (${liveHeadSha}) advanced past the diagnosed head (${diagnosedHeadSha}); re-run diagnose. Failing closed.`);
  }

  const caps = [];
  const screenshot = loadScreenshot(findings, caps);
  const { html, caps: artifactCaps } = buildArtifactHtml({
    findings,
    counts,
    pr: { number: options.pr, headSha: diagnosedHeadSha },
    screenshot,
    states: loadStateScreenshots(diagnose.states, caps),
    generatedAt: new Date().toISOString(),
  });
  caps.push(...artifactCaps);

  mkdirSync(path.dirname(path.resolve(options.htmlOutput)), { recursive: true });
  writeFileSync(options.htmlOutput, html, "utf8");

  let hosting = decideHosting({ htmlPath: path.resolve(options.htmlOutput), env });
  const policy = severityToEvent({ findings, submitAuthorized: options.submitAuthorized });

  // Off-Claude default: publish the HTML as a secret gist to yield a real hosted
  // URL. An explicit --hosted-url wins (caller already hosted it); --dry-run
  // skips the side effect. A gist-publish failure fails closed here — hosting
  // becomes `unavailable` with the stated reason, never a fabricated link.
  let hostedUrl = options.hostedUrl ?? null;
  if (!hostedUrl && hosting.hosting === "github-gist" && !options.dryRun) {
    try {
      const gist = await publishGist({ htmlPath: path.resolve(options.htmlOutput), pr: options.pr, run, env });
      hostedUrl = gist.url;
      hosting = { ...hosting, gist: { id: gist.id, url: gist.url, rawUrl: gist.rawUrl } };
    } catch (err) {
      const reason = `GitHub-native gist publish failed: ${err?.message ?? err}`;
      hosting = { hosting: "unavailable", publishable: false, htmlPath: hosting.htmlPath, reason };
      caps.push(`hosting: ${reason}`);
    }
  }

  const reviewInput = buildReviewInput({
    findings,
    headSha: diagnosedHeadSha,
    hosting,
    hostedUrl,
    driveIncomplete: diagnose.driveIncomplete ?? null,
  });
  const reviewFile = options.reviewFile
    ? path.resolve(options.reviewFile)
    : `${path.resolve(options.htmlOutput)}.review.json`;
  mkdirSync(path.dirname(reviewFile), { recursive: true });
  writeFileSync(reviewFile, `${JSON.stringify(reviewInput, null, 2)}\n`, "utf8");

  for (const cap of caps) stderr.write(`[ui-review-report] cap: ${cap}\n`);

  // A refused staging still hands back the artifacts and the gist id, so teardown can use this result.
  let review = null;
  let error = null;
  if (!options.dryRun) {
    try {
      review = postReview({ repo, pr: options.pr, reviewFile, cwd });
    } catch (err) {
      error = err?.stderr?.trim() || err?.message || String(err);
    }
  }

  const htmlPath = path.resolve(options.htmlOutput);
  const reportResult = options.out ? shellQuote(path.resolve(options.out)) : "<a file holding this stdout result>";
  const result = {
    ok: error === null,
    pr: { number: options.pr, headSha: diagnosedHeadSha },
    htmlPath,
    reviewFile,
    hosting,
    policy,
    review,
    caps,
    ...(error !== null && {
      error,
      recovery: `Staging failed. Hand the operator ${htmlPath} and ${reviewFile}. ` +
        `GitHub may have accepted the POST, so check the PR for an own pending review before you rerun the report. ` +
        (hosting.gist ? `Rerun with --hosted-url ${hosting.gist.url} and a new --out path, and keep this result for teardown, because only it names the gist. ` : "") +
        `To clean up, run loop ui-review-teardown --repo-root <p> --provision-result <p> --report-result ${reportResult} [--drive-result <p>]. ` +
        `--confirm also drops the drive's rows, removes the worktree and prunes a published gist, so first copy any artifact out of the worktree.`,
    }),
  };
  // stderr keeps the handoff when --silent, --jq, --fields or a failed --out write drop it from the result.
  if (error !== null) {
    const gist = hosting.gist ? ` gist: ${hosting.gist.url}` : "";
    stderr.write(`[ui-review-report] staging failed: ${error.replace(/\s*[\r\n]+\s*/gu, " ")} ${result.recovery}${gist}\n`);
  }
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr, ok: result.ok, out: options.out });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
