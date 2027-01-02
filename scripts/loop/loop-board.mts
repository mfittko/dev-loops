#!/usr/bin/env node
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { loadDevLoopConfig, resolveHumanMergeOnly } from "@dev-loops/core/config";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildLoopBoard, emittedAt, type WorkRecords } from "@dev-loops/core/loop/loop-board";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { assertGhSuccess, parseCommandArgs, runChild as liveRunChild } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { repoSlugFor } from "../github/_gate-artifact-paths.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL } from "../github/_comment-trust-config.mts";
import { countCompletedRounds } from "../github/_gate-rounds.mts";
import { defaultRunnerCoordinationFilePathForTarget, loadRunnerCoordinationState, resolveRepoCoordinationRoot } from "./_pr-runner-coordination.mts";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { buildLaneInfo } from "./info.mts";

const USAGE = `Usage:
  dev-loops loop board [--repo <owner/name>] [--json]
Read-only board of the changes in work, plus the pending operator actions. A change is an open PR, or
an issue without one that has a coordinator work order. Each unit is "here" (a claim, a claim history
entry or a work order in the last 24 hours, or an open question) or "elsewhere". A GitHub refresh makes two
gh calls: the open PR list (at most 1000) and one GraphQL query for the open milestones, the last 50
merged PRs and the issues without a PR. A failed query keeps the changes and gives release null.
Gate state, hand-back and work order come from local records under the main checkout's tmp/; no gate
is evaluated. It writes nothing. Prints JSON.
Each unit holds state (decision, silent, waits_ci, waits_base, ready_to_merge, running, hands_over or
unknown), stateText, decision, step, stateReadAt, stateOfOldHead and lastEventAt; the board also holds
silentAfterMinutes.
Optional:
  --repo <slug>  Repository slug (auto-detected from git remote when omitted)
  --json         Accepted for symmetry; the output is always JSON
  --help, -h     Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success (a unit whose claim or lane cannot be read carries an error field)
  1  Runtime failure, including a list of open PRs that cannot be read
  2  Argument error or invalid --jq filter
  3  Comment trust config refused`;

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, json: { type: "boolean" } };
const PR_FIELDS = "number,title,body,url,author,isDraft,headRefOid,baseRefName,mergeStateStatus,statusCheckRollup,closingIssuesReferences";

interface Options extends OutputOptions {
  repo?: string;
}

interface Seams {
  cwd?: string;
  laneInfo?: typeof buildLaneInfo;
  countRounds?: typeof countCompletedRounds;
  runChild?: typeof liveRunChild;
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
async function readOpenPrs(run: typeof liveRunChild, repo: string, env: NodeJS.ProcessEnv, cwd: string) {
  const result = await run("gh", ["pr", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", PR_FIELDS], env, undefined, { cwd });
  assertGhSuccess(result, "gh pr list");
  return JSON.parse(result.stdout);
}

const githubQuery = (issueNumbers: number[]) => `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
milestones(states:OPEN,first:50){nodes{title dueOn issues(states:OPEN,first:100){totalCount nodes{number title}}}}
pullRequests(states:MERGED,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{body mergedAt closingIssuesReferences(first:10){nodes{number repository{name owner{login}}}}}}
${issueNumbers.map((n) => `i${n}:issueOrPullRequest(number:${n}){__typename ... on Issue{state title url author{login}}}`).join("\n")}
}}`;

async function readGithub(run: typeof liveRunChild, repo: string, issueNumbers: number[], env: NodeJS.ProcessEnv, cwd: string) {
  const [owner, name] = repo.split("/");
  const result = await run("gh", ["api", "graphql", "-f", `query=${githubQuery(issueNumbers)}`, "-f", `owner=${owner}`, "-f", `name=${name}`], env, undefined, { cwd });
  let repository;
  // gh exits 1 on a partial error (one unknown number) and still prints the data.
  try { repository = JSON.parse(result.stdout)?.data?.repository; } catch { /* not JSON: the gh error below */ }
  if (!repository) assertGhSuccess(result, "gh api graphql");
  if (!repository) throw new Error("gh api graphql returned no repository");
  return repository;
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

// Parsed JSON, or null for an absent or damaged record.
const readJson = (file: string): Promise<any> => readFile(file, "utf8").then(JSON.parse).catch(() => null);
const isTime = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));

const orderTime = (order: WorkRecords["workOrders"][number]) => emittedAt(order.executionIdentity) ?? order.fileAt;

/** The work order and hand-back records under `<tmp>/coordinator-work-orders/`, keyed by issue or PR number. */
async function readWorkRecords(tmpRoot: string, repo: string): Promise<WorkRecords> {
  const root = path.join(tmpRoot, "coordinator-work-orders");
  const slug = repoSlugFor(repo);
  const workOrders: WorkRecords["workOrders"] = {};
  const handbacks: WorkRecords["handbacks"] = {};
  // The emitter keeps the case of the slug it was given.
  for (const name of (await readdir(root).catch(() => [])).filter((entry) => entry.toLowerCase() === slug)) {
    for (const unit of await readdir(path.join(root, name)).catch(() => [])) {
      // `ux-<n>` is the unit of a --ux-refine start of issue n.
      const match = /^(?:ux-)?([1-9]\d*)$/.exec(unit)?.[1];
      if (!match) continue;
      const n = Number(match);
      const currentFile = path.join(root, name, unit, "current.json");
      const fileAt = await stat(currentFile).then((stats) => stats.mtimeMs, () => null);
      if (fileAt === null) continue;
      // A damaged record, or one without an execution identity, keeps only its file time.
      const identity = (await readJson(currentFile))?.executionIdentity;
      const order = { executionIdentity: emittedAt(identity) === null ? null : identity, fileAt };
      // Two slug or unit directories can hold one number: the newest record wins, not the last one read.
      if (!workOrders[n] || orderTime(order) > orderTime(workOrders[n])) workOrders[n] = order;
      const record = await readJson(path.join(root, name, unit, "board-handback.json"));
      const handbackTime = emittedAt(record?.executionIdentity);
      if (handbackTime !== null && isTime(record.at) && !((emittedAt(handbacks[n]?.executionIdentity) ?? 0) > handbackTime)) {
        const questions = Array.isArray(record.openQuestions) ? record.openQuestions.filter((q: any) => typeof q?.question === "string") : [];
        handbacks[n] = { ...record, pr: Number.isInteger(record.pr) ? record.pr : null, openQuestions: questions };
      }
    }
  }
  return { workOrders, handbacks };
}

async function readGateState(tmpRoot: string, repo: string, pr: number) {
  const record = await readJson(path.join(tmpRoot, "gate-coordination", repoSlugFor(repo), `pr-${pr}`, "result.json"));
  return typeof record?.headSha === "string" && isTime(record.readAt) ? record : null;
}

/** `autonomy.humanMergeOnly`; a config that does not load counts as true, so a merge is never taken as the agent's. */
async function readHumanMergeOnly(repoRoot: string) {
  const loaded = await loadDevLoopConfig({ repoRoot }).catch(() => null);
  return !loaded || loaded.errors?.length > 0 || resolveHumanMergeOnly(loaded.config);
}

async function operate(opts: Options, {
  cwd = process.cwd(),
  env,
  laneInfo = buildLaneInfo,
  countRounds = countCompletedRounds,
  runChild = liveRunChild,
}: CommandContext & Seams) {
  // Bounds each child.
  const boundedRunChild: typeof liveRunChild = (command, args, childEnv, stdinText, options) => runChild(command, args, childEnv, stdinText, { timeoutMs: 60_000, ...options });
  const repo = opts.repo ?? normalizeRepoSlug(detectRepoSlug(cwd), { errorMessage: "Repo auto-detection failed. Set origin remote or use --repo." });
  const repoRoot = resolveRepoRoot(cwd);
  const mainRoot = resolveRepoCoordinationRoot(cwd);
  const tmpRoot = resolveGateArtifactTmpRoot(cwd);
  return buildLoopBoard({
    repo,
    humanMergeOnly: await readHumanMergeOnly(repoRoot),
    readOpenPrs: () => readOpenPrs(boundedRunChild, repo, env, mainRoot),
    readCoordinationStates: () => readStates(repo, cwd),
    readWorkRecords: () => readWorkRecords(tmpRoot, repo),
    readGateState: (pr) => readGateState(tmpRoot, repo, pr),
    readGithub: (issueNumbers) => readGithub(boundedRunChild, repo, issueNumbers, env, mainRoot),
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
