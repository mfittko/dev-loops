#!/usr/bin/env node
import { loadCommentTrustConfig, TRUST_REFUSAL } from "../github/_comment-trust-config.mts";
import { parseCommandArgs, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { loadSettingsForReport, resolveRefinement } from "@dev-loops/core/config";
import { autoDetectSnapshot } from "./_copilot-loop-snapshot.mts";
import { interpretLoopState, summarizeLoopInterpretation } from "@dev-loops/core/loop/copilot-loop-state";
import { listOpenPrs } from "./_loop-pr-aggregation.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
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
const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" } };

interface Options extends OutputOptions {
  repo: string;
}

interface Pr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  headRefName: string;
  authorLogin: string;
}

type Snapshot = Awaited<ReturnType<typeof autoDetectSnapshot>>;
type Interpretation = ReturnType<typeof interpretLoopState>;
type Report = ReturnType<typeof buildPrReport>;

interface Io {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
  repoRoot?: string;
}

function parseCliArgs(argv: string[]) {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (options.repo === undefined) {
    throw parseError("conductor-monitor requires --repo <owner/name>");
  }
  options.repo = options.repo.trim();
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
function summarizePrDisposition(loopDisposition: string): { bucket: "waiting" | "needsAttention" | "blocked" | "done"; needsAttention: boolean } {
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
function buildPrReport(pr: Pr, interpretation: Interpretation, interpretationSummary: ReturnType<typeof summarizeLoopInterpretation>, snapshot: Snapshot) {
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
async function buildPrReports(prs: Pr[], { repo, env, ghCommand, runChild, refinementConfig }: Io & { repo: string; refinementConfig: ReturnType<typeof resolveRefinement> }) {
  const reports: Report[] = [];
  for (const pr of prs) {
    const snapshot = await autoDetectSnapshot({ repo, pr: pr.number, draftGateResetAtMs: undefined, checkpointDir: undefined }, { env, ghCommand, runChild });
    const interpretation = interpretLoopState(snapshot, refinementConfig);
    const interpretationSummary = summarizeLoopInterpretation(interpretation);
    reports.push(buildPrReport(pr, interpretation, interpretationSummary, snapshot));
  }
  return reports;
}
function buildQueueSummary(reports: Report[]) {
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
function buildBaseResult(repo: string, reports: Report[]) {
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
  { repo }: { repo: string },
  {
    env = process.env,
    ghCommand = "gh",
    runChild = defaultRunChild,
    repoRoot = process.cwd(),
  }: Io = {},
) {
  const prs = await listOpenPrs({ repo }, { env, ghCommand, runChild });
  if (prs.length === 0) {
    return buildBaseResult(repo, []);
  }
  // Report read: the monitor writes nothing and must still report.
  const { config } = await loadSettingsForReport({ repoRoot: resolveRepoRoot(repoRoot) });
  const reports = await buildPrReports(prs, { repo, env, ghCommand, runChild, refinementConfig: resolveRefinement(config) });
  return buildBaseResult(repo, reports);
}
const SHELL: CommandShell<Options, Awaited<ReturnType<typeof runConductorMonitor>>, { cwd?: string }> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (options, { env, ghCommand, cwd = process.cwd() }) => runConductorMonitor(options, { env, ghCommand, repoRoot: cwd }),
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo & { cwd?: string }) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
