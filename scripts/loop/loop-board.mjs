#!/usr/bin/env node
import { readdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildLoopBoard } from "@dev-loops/core/loop/loop-board";
import { ASYNC_CONTEXT_ENV_MARKERS } from "@dev-loops/core/loop/run-context";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { assertGhSuccess, runChild } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";
import { countCompletedRounds } from "../github/write-gate-context.mjs";
import { defaultRunnerCoordinationFilePathForTarget, loadRunnerCoordinationState, resolveRepoCoordinationRoot } from "./_pr-runner-coordination.mjs";
import { resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { detectPrGateCoordinationState } from "./detect-pr-gate-coordination-state.mjs";
import { evaluateEarlySurface } from "./early-surface-checks.mjs";
import { buildLaneInfo } from "./info.mjs";
import { checkBaseFreshness } from "./pre-write-remote-freshness-guard.mjs";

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

function parseCliArgs(argv) {
  const opts = { help: false, repo: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, repo: { type: "string" }, json: { type: "boolean" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const fail = (text) => { throw new Error(text); };
  for (const token of tokens) {
    if (token.kind === "positional") fail(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") return { ...opts, help: true };
    if (token.name === "json") continue;
    if (token.name === "repo") {
      if (!token.value || token.value.startsWith("-")) fail("--repo requires a value");
      opts.repo = normalizeRepoSlug(token.value);
      continue;
    }
    if (matchJqOutputToken(token, opts, (t) => t.value ?? fail(`${t.rawName} requires a value`))) continue;
    fail(`Unknown option: ${token.rawName}`);
  }
  return opts;
}

// shortcut: one list of at most 1000 open PRs, raise the limit when a repo holds more.
async function readOpenPrs(run, repo, env, cwd) {
  const result = await run("gh", ["pr", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", "number"], env, undefined, { cwd });
  assertGhSuccess(result, "gh pr list");
  return JSON.parse(result.stdout).map((pr) => pr.number);
}

async function readStates(repo, cwd) {
  const dir = path.dirname(defaultRunnerCoordinationFilePathForTarget({ repo, pr: 1 }, cwd));
  const names = await readdir(dir).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const prs = names.flatMap((name) => /^pr-([1-9]\d*)\.json$/.exec(name)?.[1] ?? []).map(Number);
  return Promise.all(prs.map(async (pr) => {
    try {
      const { state } = await loadRunnerCoordinationState({ repo, pr, cwd });
      return state ? { pr, state } : { pr, error: "runner coordination file holds no state" };
    } catch (error) {
      return { pr, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}

export async function runCli(argv = process.argv.slice(2), {
  stdout = process.stdout,
  stderr = process.stderr,
  cwd = process.cwd(),
  env = process.env,
  detect = detectPrGateCoordinationState,
  laneInfo = buildLaneInfo,
  countRounds = countCompletedRounds,
  runChild: run = runChild,
} = {}) {
  // Bounds each child. An injected runChild also keeps the read-only result out of the shared context snapshot.
  const boundedRunChild = (command, args, childEnv, stdinText, options) => run(command, args, childEnv, stdinText, { timeoutMs: 60_000, ...options });
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) { stdout.write(`${USAGE}\n`); return; }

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
    // The detector drops these two checks for an injected runChild unless they are passed.
    checkBaseFreshness: (args) => checkBaseFreshness({ ...args, fetch: false }),
    evaluateEarlySurface,
    releaseAsyncRunnerOwnershipImpl: async () => ({}),
  };
  const board = await buildLoopBoard({
    readOpenPrs: () => readOpenPrs(boundedRunChild, repo, runtime.env, mainRoot),
    readCoordinationStates: () => readStates(repo, cwd),
    readGateCoordination: (pr) => detect({ repo, pr, lightweight: false, spike: false }, runtime),
    readLaneInfo: (pr) => laneInfo({ kind: "pr", number: pr, repo, prNumber: pr, cwd }),
    countRounds: async (pr, gate, headSha) => await countRounds({ repo, pr, gate, headSha }, { repoRoot, includeLiveCurrentHead: true }) - 1,
  });
  process.exitCode = emitResult(board, { jq: opts.jq, silent: opts.silent, fields: opts.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h"));
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
