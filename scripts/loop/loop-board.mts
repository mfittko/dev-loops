#!/usr/bin/env node
import { readdir } from "node:fs/promises";
import path from "node:path";
import { detectRepoSlug, normalizeRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { createGitHubClient, listPullRequests } from "@dev-loops/core/github/rest-reads";
import { buildLoopBoard } from "@dev-loops/core/loop/loop-board";
import { ASYNC_CONTEXT_ENV_MARKERS } from "@dev-loops/core/loop/run-context";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, runChild } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { loadCommentTrustConfig, TRUST_REFUSAL } from "../github/_comment-trust-config.mts";
import { countCompletedRounds } from "../github/_gate-rounds.mts";
import { defaultRunnerCoordinationFilePathForTarget, loadRunnerCoordinationState, resolveRepoCoordinationRoot } from "./_pr-runner-coordination.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { detectPrGateCoordinationState } from "./detect-pr-gate-coordination-state.mts";
import { buildLaneInfo } from "./info.mts";
import { checkBaseFreshness } from "./pre-write-remote-freshness-guard.mts";

const USAGE = `Usage:
  dev-loops loop board [--repo <owner/name>] [--json]
Read-only board of every open PR with an active runner claim or a coordination history entry in the
last 24 hours, plus the pending operator actions. Units with nextAction report_done are omitted.
It lists at most 1000 open PRs. A claim of a PR that is not open is not read further.
It writes nothing to GitHub. Prints JSON.
It runs no git fetch. A board read does not record a base-only carried verdict, so it can show a
gate as needed. The base check uses the last fetched origin ref, so approve merge can show for a
head that is behind its base. An old origin ref can also show a false size growth stop as unblock.
Optional:
  --repo <slug>  Repository slug (auto-detected from git remote when omitted)
  --json         Accepted for symmetry; the output is always JSON
  --help, -h     Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success (a unit that cannot be read carries an error field)
  1  Runtime failure, including a list of open PRs that cannot be read
  2  Argument error or invalid --jq filter
  3  Comment trust config refused`;

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, json: { type: "boolean" } };

interface Options extends OutputOptions {
  repo?: string;
}

interface Seams {
  cwd?: string;
  detect?: typeof detectPrGateCoordinationState;
  laneInfo?: typeof buildLaneInfo;
  countRounds?: typeof countCompletedRounds;
}

type Board = Awaited<ReturnType<typeof buildLoopBoard>>;

function parseCliArgs(argv: string[]) {
  const parseError = buildParseError(USAGE);
  const opts = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (!opts.help && opts.repo !== undefined) {
    try {
      opts.repo = normalizeRepoSlug(opts.repo);
    } catch (error) {
      throw parseError(error instanceof Error ? error.message : String(error));
    }
  }
  return opts;
}

// shortcut: one list of at most 1000 open PRs, raise the limit when a repo holds more.
async function readOpenPrs(repo: string, env: NodeJS.ProcessEnv): Promise<number[]> {
  try {
    const { owner, name } = parseRepoSlug(repo);
    // The signal is the deadline of the whole read.
    const client = await createGitHubClient({ env, signal: AbortSignal.timeout(60_000) });
    const rows = await listPullRequests(client, { owner, repo: name, fields: ["number"], limit: 1000 });
    return rows.map((row) => row.number as number);
  } catch (error) {
    throw new Error(`Listing the open PRs failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readStates(repo: string, cwd: string) {
  const dir = path.dirname(defaultRunnerCoordinationFilePathForTarget({ repo, pr: 1 }, cwd));
  const names = await readdir(dir).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const prs = names.flatMap((name) => /^pr-([1-9]\d*)\.json$/.exec(name)?.[1] ?? []).map(Number);
  return Promise.all(prs.map(async (pr) => {
    try {
      const target = { repo, pr, cwd };
      const { state } = await loadRunnerCoordinationState(target);
      return state ? { pr, state } : { pr, error: "runner coordination file holds no state" };
    } catch (error) {
      return { pr, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}

async function operate(opts: Options, {
  cwd = process.cwd(),
  env,
  detect = detectPrGateCoordinationState,
  laneInfo = buildLaneInfo,
  countRounds = countCompletedRounds,
}: CommandContext & Seams) {
  // Bounds each child.
  const boundedRunChild: typeof runChild = (command, args, childEnv, stdinText, options) => runChild(command, args, childEnv, stdinText, { timeoutMs: 60_000, ...options });
  const repo = opts.repo ?? normalizeRepoSlug(detectRepoSlug(cwd), { errorMessage: "Repo auto-detection failed. Set origin remote or use --repo." });
  const repoRoot = resolveRepoRoot(cwd);
  const mainRoot = resolveRepoCoordinationRoot(cwd);
  // No run identity: a board read must neither refresh, release nor be refused by any runner claim.
  const runtime = {
    repoRoot,
    cwd: mainRoot,
    env: Object.fromEntries(Object.entries(env).filter(([key]) => !ASYNC_CONTEXT_ENV_MARKERS.includes(key))),
    runChild: boundedRunChild,
    // Skips the detector's carried-verdict comment, its local judge-file write, its local conflict-file read and its stale or exited runner claim refusal.
    readOnly: true,
    // The base check runs without a fetch: a board read runs no git fetch.
    checkBaseFreshness: (args: Parameters<typeof checkBaseFreshness>[0]) => checkBaseFreshness({ ...args, fetch: false }),
    releaseAsyncRunnerOwnershipImpl: async () => ({}),
  };
  return buildLoopBoard({
    readOpenPrs: () => readOpenPrs(repo, runtime.env),
    readCoordinationStates: () => readStates(repo, cwd),
    readGateCoordination: (pr) => detect({ repo, pr, lightweight: false, spike: false }, runtime),
    // buildLaneInfo infers `prNumber` from its null default, so the number needs the cast.
    readLaneInfo: (pr) => laneInfo({ kind: "pr", number: pr, repo, prNumber: pr, cwd } as unknown as Parameters<typeof buildLaneInfo>[0]),
    countRounds: async (pr, gate, headSha) => await countRounds({ repo, pr, gate, headSha }, { repoRoot, includeLiveCurrentHead: true }) - 1,
  });
}

const SHELL: CommandShell<Options, Board, Seams> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  argumentExit: 2,
  operate,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
