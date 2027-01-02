#!/usr/bin/env node
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDevLoopConfig, resolveHumanMergeOnly } from "@dev-loops/core/config";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildLoopBoard, emittedAt } from "@dev-loops/core/loop/loop-board";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { assertGhSuccess, runChild } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { repoSlugFor } from "../github/_gate-artifact-paths.mjs";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";
import { countCompletedRounds } from "../github/write-gate-context.mjs";
import { defaultRunnerCoordinationFilePathForTarget, loadRunnerCoordinationState, resolveRepoCoordinationRoot } from "./_pr-runner-coordination.mjs";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { buildLaneInfo } from "./info.mjs";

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

const PR_FIELDS = "number,title,body,url,author,isDraft,headRefOid,baseRefName,mergeStateStatus,statusCheckRollup,closingIssuesReferences";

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
  const result = await run("gh", ["pr", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", PR_FIELDS], env, undefined, { cwd });
  assertGhSuccess(result, "gh pr list");
  return JSON.parse(result.stdout);
}

const githubQuery = (issueNumbers) => `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
milestones(states:OPEN,first:50){nodes{title dueOn issues(states:OPEN,first:100){totalCount nodes{number title}}}}
pullRequests(states:MERGED,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{body mergedAt closingIssuesReferences(first:10){nodes{number repository{name owner{login}}}}}}
${issueNumbers.map((n) => `i${n}:issueOrPullRequest(number:${n}){__typename ... on Issue{state title url author{login}}}`).join("\n")}
}}`;

async function readGithub(run, repo, issueNumbers, env, cwd) {
  const [owner, name] = repo.split("/");
  const result = await run("gh", ["api", "graphql", "-f", `query=${githubQuery(issueNumbers)}`, "-f", `owner=${owner}`, "-f", `name=${name}`], env, undefined, { cwd });
  let repository;
  // gh exits 1 on a partial error (one unknown number) and still prints the data.
  try { repository = JSON.parse(result.stdout)?.data?.repository; } catch { /* not JSON: the gh error below */ }
  if (!repository) assertGhSuccess(result, "gh api graphql");
  if (!repository) throw new Error("gh api graphql returned no repository");
  return repository;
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

const readJson = (file) => readFile(file, "utf8").then(JSON.parse).catch(() => null);
const isTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

const orderTime = (order) => emittedAt(order.executionIdentity) ?? order.fileAt;

/** The work order and hand-back records under `<tmp>/coordinator-work-orders/`, keyed by issue or PR number. */
async function readWorkRecords(tmpRoot, repo) {
  const root = path.join(tmpRoot, "coordinator-work-orders");
  const slug = repoSlugFor(repo);
  const workOrders = {};
  const handbacks = {};
  // The emitter keeps the case of the slug it was given.
  for (const name of (await readdir(root).catch(() => [])).filter((entry) => entry.toLowerCase() === slug)) {
    for (const unit of await readdir(path.join(root, name)).catch(() => [])) {
      // `ux-<n>` is the unit of a --ux-refine start of issue n.
      const n = /^(?:ux-)?([1-9]\d*)$/.exec(unit)?.[1];
      if (!n) continue;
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
      if (handbackTime !== null && isTime(record.at) && !(emittedAt(handbacks[n]?.executionIdentity) > handbackTime)) {
        const questions = Array.isArray(record.openQuestions) ? record.openQuestions.filter((q) => typeof q?.question === "string") : [];
        handbacks[n] = { ...record, pr: Number.isInteger(record.pr) ? record.pr : null, openQuestions: questions };
      }
    }
  }
  return { workOrders, handbacks };
}

async function readGateState(tmpRoot, repo, pr) {
  const record = await readJson(path.join(tmpRoot, "gate-coordination", repoSlugFor(repo), `pr-${pr}`, "result.json"));
  return typeof record?.headSha === "string" && isTime(record.readAt) ? record : null;
}

/** `autonomy.humanMergeOnly`; a config that does not load counts as true, so a merge is never taken as the agent's. */
async function readHumanMergeOnly(repoRoot) {
  const loaded = await loadDevLoopConfig({ repoRoot }).catch(() => null);
  return !loaded || loaded.errors?.length > 0 || resolveHumanMergeOnly(loaded.config);
}

export async function runCli(argv = process.argv.slice(2), {
  stdout = process.stdout,
  stderr = process.stderr,
  cwd = process.cwd(),
  env = process.env,
  laneInfo = buildLaneInfo,
  countRounds = countCompletedRounds,
  runChild: run = runChild,
} = {}) {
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
  const tmpRoot = resolveGateArtifactTmpRoot(cwd);
  const board = await buildLoopBoard({
    repo,
    humanMergeOnly: await readHumanMergeOnly(repoRoot),
    readOpenPrs: () => readOpenPrs(boundedRunChild, repo, env, mainRoot),
    readCoordinationStates: () => readStates(repo, cwd),
    readWorkRecords: () => readWorkRecords(tmpRoot, repo),
    readGateState: (pr) => readGateState(tmpRoot, repo, pr),
    readGithub: (issueNumbers) => readGithub(boundedRunChild, repo, issueNumbers, env, mainRoot),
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
