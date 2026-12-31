#!/usr/bin/env node
// Discover issues parked in the non-pickup park column WITHOUT a refinement
// artifact — the fail-safe backstop diverts un-refined issues here rather than
// into the pickup column. This is the deterministic query a headless/auto
// dev-loop session uses to find items it should auto-refine (via the refiner /
// loop-grill --auto) and then promote into the pickup column (via `queue move`;
// an already-parked item is on the board, so `add-queue-item` is a no-op for it).
// It is PURE-DETERMINISTIC: it reads the
// board (list-queue-items) and each issue body (gh issue view) and runs the
// single-source refinement-completeness module (detectIssueRefinementArtifact).
// It NEVER grills, NEVER synthesizes ACs, and runs NO LLM / inline interpreter —
// synthesizing the missing artifact is an orchestration-layer responsibility,
// not this script's.
//
// The park column is the configured queue.nonSuccessStatus (default "Backlog");
// PRs are skipped because the refinement gate is issue-only.
import { isDirectCliRun } from "../_core-helpers.mts";
import { runChild as _runChild, parseCommandArgs } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, formatCodedError, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { main as listQueueItems } from "@dev-loops/core/projects/list-queue-items";
import { repoLinkedDocResolver } from "../loop/detect-issue-refinement-artifact.mts";
import { fetchIssueBody } from "../loop/_issue-refinement-reader.mts";
import { applyDevloopsBoard } from "./_resolve-project.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
import { nonSuccessBoardColumn } from "@dev-loops/core/loop/queue-board-sync";
import { classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";
import {
  MALFORMED_AC_DOD_MATRIX_FINDING,
  MISSING_AC_DOD_MATRIX_FINDING,
  MISSING_EXPLICIT_NON_GOALS_FINDING,
  detectIssueRefinementArtifact,
  REFINEMENT_ARTIFACT_SOURCES,
} from "@dev-loops/core/loop/issue-refinement-artifact";
import {
  SPEC_CHANGED_SINCE_GRILL_REASON,
  detectSpecChangedSinceGrill,
  fetchSpecChangeFacts,
} from "@dev-loops/core/loop/refinement-grill-state";

const USAGE = `Usage: dev-loops queue parked-unrefined --repo <owner/name> [--project <number|id>]

List issues parked in the non-pickup park column (queue.nonSuccessStatus,
default "Backlog") that carry NO refinement artifact — the items a headless/
auto dev-loop session should auto-refine (refiner / loop-grill --auto) and then
promote into the pickup column (via queue move). Deterministic: reads the board + each issue body and runs the same
refinement-completeness check as the enqueue gate. It never grills or mutates.

Options:
  --repo <owner/name>     Required. Repository to scope the project search.
  --project <number|id>   Project number (integer) or node ID. When omitted,
                          resolved from the .devloops tracker.board
                          number / title.
  --help, -h              Show this help.

Output (stdout):
  JSON: { ok: true, parkedColumn, items: [ { issueNumber, title, url, itemId,
          finding, reason, missing } ... ] }
  items lists ONLY un-refined issues in the park column (refined issues and PRs
  are excluded). A refined issue whose spec changed after its latest grill is
  listed with finding spec_changed_since_grill. An empty array means nothing is parked awaiting refinement.

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success (list may be empty)
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, or column not found
`.trim();

interface Args extends OutputOptions {
  repo?: string;
  project?: string;
  projectTitle?: string;
}

interface Seams {
  cwd?: string;
  runChild?: typeof _runChild;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, project: { type: "string" } };

function parseCliArgs(argv: string[]): Args {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE, code: "INVALID_ARGS" });
  const args = parseCommandArgs<Args>(argv, OPTIONS, parseError);
  if (!args.help && args.repo === undefined) {
    throw Object.assign(new Error("--repo is required (owner/name)"), { usage: USAGE, code: "INVALID_REPO" });
  }
  return args;
}

// Fixed-bound concurrency limiter: runs `fn` over `items` in chunks of `limit`,
// preserving result order (index-stable) regardless of per-item completion
// order. Fail-closed: a chunk's Promise.all rejects on the first per-item
// throw and propagates it (like a sequential loop). Unlike a sequential loop
// it does not cancel the chunk's other in-flight calls — Promise.all cannot —
// so siblings already started run to completion before the rejection surfaces.
async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  for (let i = 0; i < items.length; i += limit) {
    const chunk = items.slice(i, i + limit);
    const chunkResults = await Promise.all(chunk.map((item) => fn(item)));
    for (let j = 0; j < chunkResults.length; j++) results[i + j] = chunkResults[j];
  }
  return results;
}

const BODY_FETCH_CONCURRENCY = 4;

// The enqueue gate's per-finding vocabulary (one taxonomy, no drift):
// a matrix miss reports the actually-missing arm, not the full source
// list — a matrix-missing issue names the mapping table, not everything.
// Keys derive from the exported findings so the map cannot drift from the
// predicate's vocabulary (a typo'd key would silently fall back).
const MISSING_BY_FINDING = new Map<string, string[]>([
  [MISSING_AC_DOD_MATRIX_FINDING, ["AC→DoD mapping matrix"]],
  [MALFORMED_AC_DOD_MATRIX_FINDING, ["valid AC→DoD mapping matrix"]],
  [MISSING_EXPLICIT_NON_GOALS_FINDING, ["explicit Non-goals section"]],
]);

async function main(args: Args, { env = process.env, runChild = _runChild, cwd = process.cwd() }: Seams & { env?: NodeJS.ProcessEnv } = {}) {
  // parseCliArgs requires --repo.
  const repo = args.repo!;
  // The park column is where the enqueue fail-safe diverts un-refined issues.
  const parkedColumn = nonSuccessBoardColumn(cwd);
  const listed = await listQueueItems(
    { repo, project: args.project, projectTitle: args.projectTitle, column: parkedColumn },
    { env, cwd },
  );
  const items = listed.items ?? [];

  const perItem = await mapConcurrent(items, BODY_FETCH_CONCURRENCY, async (item) => {
    // Issue-only: a PR in the park column is not gated by the refinement check.
    if (item.issueNumber == null) return null;
    const body = await fetchIssueBody(
      { repo, issue: item.issueNumber },
      { env, runChild },
    );
    const artifact = detectIssueRefinementArtifact({ body, resolveLinkedDoc: repoLinkedDocResolver(cwd) });
    // finding !== null is the explicit "fails the refinement floor" signal:
    // no refinement artifact, or an incomplete matrix arm — an
    // AC-only or DoD-only body carries a partial artifact but still fails.
    const entry = {
      issueNumber: item.issueNumber,
      title: item.title ?? null,
      url: item.url ?? null,
      itemId: item.itemId ?? null,
    };
    if (artifact.finding === null) {
      // The pickup gate also diverts a complete artifact whose spec changed
      // after the latest grill (GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL).
      const facts = await fetchSpecChangeFacts({ repo, number: item.issueNumber, env, runChild });
      if (!detectSpecChangedSinceGrill({ comments: facts.comments as never[], bodyLastEditedAt: facts.lastEditedAt, commentsTruncated: facts.commentsTruncated })) return null;
      return {
        ...entry,
        finding: SPEC_CHANGED_SINCE_GRILL_REASON,
        reason: "A comment or body edit came after what the latest \"🔬 Grill / refinement results\" comment covers.",
        missing: ["grill pass after the latest spec change"],
      };
    }
    return {
      ...entry,
      finding: artifact.finding,
      reason: artifact.reason,
      missing: MISSING_BY_FINDING.get(artifact.finding) ?? [...REFINEMENT_ARTIFACT_SOURCES],
    };
  });
  const unrefined = perItem.filter((x) => x !== null);

  return { ok: true, parkedColumn, items: unrefined };
}

async function operate(args: Args, { env, runChild, cwd: start = process.cwd() }: CommandContext & Seams) {
  const cwd = resolveRepoRoot(start);
  // Resolve the board from .devloops when --project is absent.
  await applyDevloopsBoard(args, cwd, undefined);
  return main(args, { env, runChild, cwd });
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>, Seams> = { usage: USAGE, parse: parseCliArgs, operate, formatError: formatCodedError, errorExit: classifyQueueExitCode, strictPaths: false };

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { main, parseCliArgs, runCli };
