#!/usr/bin/env node
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";
import { requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { loadDevLoopConfig, resolveRefinement } from "@dev-loops/core/config";
import { autoDetectSnapshot } from "./detect-copilot-loop-state.mjs";
import { interpretLoopState, summarizeLoopInterpretation } from "@dev-loops/core/loop/copilot-loop-state";
import { listOpenPrs } from "./_loop-pr-aggregation.mjs";
import { resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
const USAGE = `Usage: conductor-monitor.mjs --repo <owner/name>
Aggregate Copilot-loop status across all open PRs in one repo.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
Success output (stdout, JSON):
  {
    "ok": true,
    "repo": "owner/repo",
    "checkedAt": "...",
    "prCount": 2,
    "queueStatus": "queue_complete"|"monitoring"|"attention_needed",
    "needsAttentionCount": 1,
    "summary": {
      "waiting": 1,
      "needsAttention": 1,
      "blocked": 0,
      "done": 0
    },
    "prs": [
      {
        "number": 17,
        "title": "...",
        "url": "...",
        "isDraft": false,
        "headRefName": "...",
        "authorLogin": "...",
        "state": "waiting_for_copilot_review",
        "nextAction": "...",
        "loopDisposition": "pending",
        "terminal": false,
        "needsAttention": false,
        "snapshot": {
          "ciStatus": "none",
          "copilotReviewRequestStatus": "requested",
          "copilotReviewOnCurrentHead": false,
          "unresolvedThreadCount": 0,
          "actionableThreadCount": 0,
          "copilotReviewRoundCount": 0
        }
      }
    ]
  }
Queue status values:
  queue_complete   No open PRs remain in the repo queue
  monitoring       Open PRs exist, but all are in healthy wait states
  attention_needed At least one open PR needs human-in-the-loop follow-up
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, gh failure, or indeterminate PR status
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = buildParseError(USAGE);

function parseCliArgs(argv) {
  const options = {
    help: false,
    repo: undefined,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined) {
    throw parseError("conductor-monitor requires --repo <owner/name>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
function summarizePrDisposition(loopDisposition) {
  switch (loopDisposition) {
    case "pending":
      return { bucket: "waiting", needsAttention: false };
    case "blocked":
      return { bucket: "blocked", needsAttention: true };
    case "done":
      return { bucket: "done", needsAttention: false };
    case "unresolved_feedback":
    case "clean_converged":
    case "action_required":
      return { bucket: "needsAttention", needsAttention: true };
    default:
      return { bucket: "needsAttention", needsAttention: true };
  }
}
function buildPrReport(pr, interpretation, interpretationSummary, snapshot) {
  const disposition = summarizePrDisposition(interpretationSummary.loopDisposition);
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    isDraft: pr.isDraft,
    headRefName: pr.headRefName,
    authorLogin: pr.authorLogin,
    state: interpretation.state,
    nextAction: interpretation.nextAction,
    loopDisposition: interpretationSummary.loopDisposition,
    terminal: interpretationSummary.terminal,
    needsAttention: disposition.needsAttention,
    bucket: disposition.bucket,
    snapshot: {
      ciStatus: snapshot.ciStatus,
      copilotReviewRequestStatus: snapshot.copilotReviewRequestStatus,
      copilotReviewOnCurrentHead: snapshot.copilotReviewOnCurrentHead,
      unresolvedThreadCount: snapshot.unresolvedThreadCount,
      actionableThreadCount: snapshot.actionableThreadCount,
      copilotReviewRoundCount: snapshot.copilotReviewRoundCount,
    },
  };
}
async function buildPrReports(prs, { repo, env, ghCommand, runChild, refinementConfig }) {
  const reports = [];
  for (const pr of prs) {
    const snapshot = await autoDetectSnapshot({ repo, pr: pr.number }, { env, ghCommand, runChild });
    const interpretation = interpretLoopState(snapshot, refinementConfig);
    const interpretationSummary = summarizeLoopInterpretation(interpretation);
    reports.push(buildPrReport(pr, interpretation, interpretationSummary, snapshot));
  }
  return reports;
}
function buildQueueSummary(reports) {
  return reports.reduce((accumulator, pr) => {
    accumulator[pr.bucket] += 1;
    return accumulator;
  }, {
    waiting: 0,
    needsAttention: 0,
    blocked: 0,
    done: 0,
  });
}
function buildBaseResult(repo, reports) {
  const summary = buildQueueSummary(reports);
  const needsAttentionCount = summary.needsAttention + summary.blocked;
  const queueStatus = reports.length === 0
    ? "queue_complete"
    : (needsAttentionCount > 0 ? "attention_needed" : "monitoring");
  return {
    ok: true,
    repo,
    checkedAt: new Date().toISOString(),
    prCount: reports.length,
    queueStatus,
    needsAttentionCount,
    summary,
    prs: reports.map(({ bucket, ...pr }) => pr),
  };
}
export async function runConductorMonitor(
  { repo },
  {
    env = process.env,
    ghCommand = "gh",
    runChild = defaultRunChild,
    repoRoot = process.cwd(),
  } = {},
) {
  const prs = await listOpenPrs({ repo }, { env, ghCommand, runChild });
  // An empty queue reads no config, so a config load error cannot fail it.
  if (prs.length === 0) {
    return buildBaseResult(repo, []);
  }
  const { config } = await loadDevLoopConfig({ repoRoot: resolveRepoRoot(repoRoot) });
  const reports = await buildPrReports(prs, { repo, env, ghCommand, runChild, refinementConfig: resolveRefinement(config) });
  return buildBaseResult(repo, reports);
}
export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", cwd = process.cwd() } = {},
) {
  const options = parseCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const result = await runConductorMonitor(options, {
    env,
    ghCommand,
    repoRoot: cwd,
  });
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseCliArgs(process.argv.slice(2)).help);
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
