/**
 * Raw CI reads and pull request facts. No result holds comment or review text. This module imports only the
 * GitHub transport; callers apply dev-loops check names and classification.
 */
import {
  getCommitComparison, getPullRequest, getPullRequestCheckRollup, getPullRequestHeadSha, getRequestedReviewers,
  listCommitCheckRuns, listCommitCheckSuites, listCommitStatuses, listCommitWorkflowRuns, listTimelineEvents,
  downloadArtifactZip, getPullRequestChecks, listRepositoryArtifacts, createGitHubClient, listPullRequestFiles, listWorkflowFileRuns, getViewer, queryPullRequest,
  getRateLimit, getWorkflowRun, listRunJobsPage, listWorkflowRuns, downloadJobLog, listCheckRunAnnotations, getReviewThread,
} from "./ci-issue-transport.mts";
import { isRateLimitError } from "./gh.mts";
import { counted, open } from "./issue-reads.mts";
import type { Runtime } from "./issue-reads.mts";

// GitHub lists no more files of a pull request.
const MAX_PR_FILES = 3000;

/** The changed file paths of a pull request. A list at the limit of GitHub is an error, never a partial list. */
export async function readPrFilePaths(
  { owner, repo, pr }: { owner: string; repo: string; pr: number },
  { env, cwd, signal }: { env: Record<string, string | undefined>; cwd: string; signal: AbortSignal },
): Promise<string[]> {
  const client = await createGitHubClient({ env, cwd, signal });
  const paths: string[] = [];
  for (let page = 1; ; page += 1) {
    const files = await listPullRequestFiles(client, { owner, repo, pr, perPage: 100, page });
    if (!Array.isArray(files)) throw new Error("the answer of GitHub is not a file list");
    paths.push(...files.map((file: { filename: string }) => file.filename));
    if (paths.length >= MAX_PR_FILES) throw new Error(`GitHub lists at most ${MAX_PR_FILES} files of a pull request`);
    if (files.length < 100) return paths;
  }
}

// null when GitHub did not give a usable answer: an HTTP or network failure, or a page without the list. An error
// with a `code` (rate limit, refusal, pacing) is thrown.
const listOrNull = <T,>(read: Promise<T>) => read.catch((error: any) => {
  if (error.code) throw error;
  return null;
});

/**
 * Every check run and commit status of one head SHA. A list is null when its read failed or a page has no list.
 * A rate limit or a missing login is thrown.
 */
export async function readHeadCi({ repo, headSha }: { repo: string; headSha: string }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  const commit = { ...target, ref: headSha };
  const [checkRuns, statuses] = await Promise.all([
    listOrNull(listCommitCheckRuns(client, commit)),
    listOrNull(listCommitStatuses(client, commit)),
  ]);
  return { checkRuns, statuses };
}

/** Every commit status of one head SHA. A failed read is thrown. */
export async function readHeadStatuses({ repo, headSha }: { repo: string; headSha: string }, runtime: ReadRuntime = {}): Promise<any[]> {
  const { client, target } = await counted(repo, runtime);
  return listCommitStatuses(client, { ...target, ref: headSha });
}

/** The checks of a pull request head with their `gh pr checks` buckets. */
export async function readPrChecks({ repo, pr }: Target, runtime: ReadRuntime = {}) {
  const { client, target } = await counted(repo, runtime);
  return getPullRequestChecks(client, { ...target, pr: Number(pr) });
}

/** The workflow artifacts of a repository with exactly this name. */
export async function readArtifacts({ repo, name }: { repo: string; name: string }, runtime: ReadRuntime = {}): Promise<any[]> {
  const { client, target } = await counted(repo, runtime);
  return listRepositoryArtifacts(client, { ...target, name });
}

/** The zip of one artifact, at most `maxBytes`. The signed download address is read without the token. */
export async function readArtifactZip({ repo, artifactId, maxBytes }: { repo: string; artifactId: number; maxBytes: number }, runtime: ReadRuntime = {}): Promise<Buffer> {
  const { client, target } = await counted(repo, runtime);
  return downloadArtifactZip(client, { ...target, artifactId, maxBytes, signal: runtime.signal });
}

/** Every workflow run of one head SHA with the fields of the replaced-run rule, or null under the same conditions as the `readHeadCi` lists. */
export async function readHeadWorkflowRuns({ repo, headSha }: { repo: string; headSha: string }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return listOrNull(listCommitWorkflowRuns(client, { ...target, ref: headSha, limit: Infinity, excludePullRequests: true }));
}

/** Every check suite of one head SHA, or null under the same conditions as the `readHeadCi` lists. */
export async function readHeadCheckSuites({ repo, headSha }: { repo: string; headSha: string }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return listOrNull(listCommitCheckSuites(client, { ...target, ref: headSha }));
}

/**
 * The PR head and its status check rollup. A rate-limited GraphQL read falls back to the REST pulls endpoint, which
 * has no rollup: only then is `statusCheckRollup` null (expected checks unknown).
 */
export async function readPrHead({ repo, pr }: { repo: string; pr: number | string }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  const pull = { ...target, pr: Number(pr) };
  let headSha;
  let statusCheckRollup = null;
  try {
    ({ headRefOid: headSha, statusCheckRollup } = await getPullRequestCheckRollup(client, pull));
  } catch (error) {
    if (!isRateLimitError(error)) throw error;
    // A failed REST read surfaces the original rate-limit error so the caller's wait path engages.
    headSha = await getPullRequestHeadSha(client, pull).catch(() => { throw error; });
  }
  headSha = typeof headSha === "string" ? headSha.trim() : "";
  if (headSha.length === 0) {
    throw new Error("Missing required PR facts: headRefOid");
  }
  return { headSha, statusCheckRollup };
}

type Target = { repo: string; pr: number | string };
type ReadRuntime = { env?: Record<string, string | undefined>; client?: any; signal?: AbortSignal; runChild?: any };

async function readPrField({ repo, pr }: Target, field: string, runtime: ReadRuntime): Promise<string> {
  const { client, target } = await counted(repo, runtime);
  const value = (await getPullRequest(client, { ...target, pr: Number(pr), fields: [field] }))[field];
  return typeof value === "string" ? value.trim() : "";
}

/** The lowercased head commit of a pull request. An answer without one is an error. */
export async function readPrHeadSha(pull: Target, runtime: ReadRuntime = {}): Promise<string> {
  const head = (await readPrField(pull, "headRefOid", runtime)).toLowerCase();
  if (!head) throw new Error(`The read of pull request #${pull.pr} returned no headRefOid`);
  return head;
}

/** The head, base and labels of a pull request under the field names of `gh pr view --json`. */
export async function readPrBranchFacts({ repo, pr }: Target, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getPullRequest(client, { ...target, pr: Number(pr), fields: ["headRefName", "headRefOid", "baseRefName", "labels"] });
}

/** The head and whole check rollup of a pull request, as `gh pr view --json headRefOid,statusCheckRollup` names them. */
export async function readPrRollup({ repo, pr }: Target, runtime: ReadRuntime = {}): Promise<{ pr: any }> {
  const { client, target } = await counted(repo, runtime);
  return { pr: await getPullRequest(client, { ...target, pr: Number(pr), fields: ["headRefOid", "statusCheckRollup"] }) };
}

/** The base branch name of a pull request, or "" when the answer has none. */
export const readPrBaseRefName = (pull: Target, runtime: ReadRuntime = {}) => readPrField(pull, "baseRefName", runtime);

/** The answer of the compare API for `base...head`. */
export async function compareCommits({ repo, base, head }: { repo: string; base: string; head: string }, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getCommitComparison(client, { ...target, base, head });
}

/** The requested reviewers of a pull request, as REST answers them. */
export async function readRequestedReviewers({ repo, pr }: Target, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getRequestedReviewers(client, { ...target, pr: Number(pr) });
}

/** Every review request of the timeline of a pull request: who was asked and when. */
export async function readReviewRequests({ repo, pr }: Target, runtime: ReadRuntime = {}): Promise<{ login: unknown; createdAt: string }[]> {
  const { client, target } = await counted(repo, runtime);
  const events = await listTimelineEvents(client, { ...target, issue: Number(pr) });
  return events
    .filter((event: any) => event?.event === "review_requested")
    .map((event: any) => ({ login: event.requested_reviewer?.login, createdAt: event.created_at }));
}

/** At most `limit` workflow runs of one commit, in the shape of `gh run list --json`. */
export async function listCommitRunViews({ repo, commit, limit }: { repo: string; commit: string; limit: number }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return listWorkflowRuns(client, { ...target, commit, limit });
}

/** One run with its jobs, in the shape of `gh run view --json`. A missing run throws with `status` 404. */
export async function readRun({ repo, runId }: { repo: string; runId: number | string }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return getWorkflowRun(client, { ...target, runId: Number(runId) });
}

/** A job of a workflow run; `databaseId` is its job id. */
export interface RunJob {
  databaseId: number;
  name: string;
  conclusion?: string;
}

/** Every job of the latest attempt of one run. */
export async function listRunJobs({ repo, runId }: { repo: string; runId: number | string }, runtime: Runtime = {}): Promise<RunJob[]> {
  const { client, target } = await open(repo, runtime);
  const jobs: RunJob[] = [];
  for (let page = 1; ; page += 1) {
    const data: unknown = await listRunJobsPage(client, { ...target, runId: Number(runId), page, perPage: 100 });
    const batch: unknown = Object(data).jobs;
    if (!Array.isArray(batch)) throw new Error("Unexpected GitHub response for run jobs: not a list");
    jobs.push(...batch.map((job) => ({ databaseId: job.id, name: job.name, conclusion: job.conclusion })));
    if (batch.length < 100) return jobs;
  }
}

/** The first 100 annotations of one check run. */
export async function readCheckRunAnnotations({ repo, checkRunId }: { repo: string; checkRunId: number }, runtime: Runtime = {}): Promise<({ annotation_level?: string; message?: string } | null)[]> {
  const { client, target } = await open(repo, runtime);
  return listCheckRunAnnotations(client, { ...target, checkRunId });
}

const JOB_LOG_TIMEOUT_MS = 120_000;

/** The plain text log of one job. */
export async function readJobLog({ repo, jobId }: { repo: string; jobId: number }, runtime: Runtime = {}): Promise<string> {
  const { client, target } = await open(repo, runtime);
  // The log host is outside the client, so the download needs its own deadline.
  return downloadJobLog(client, { ...target, jobId, signal: runtime.signal ?? AbortSignal.timeout(JOB_LOG_TIMEOUT_MS) });
}

/** One review thread by its node id, with its first comment, or null when no such node exists. */
export async function readReviewThread({ threadId }: { threadId: string }, { env = process.env, client, signal }: Runtime = {}) {
  return getReviewThread(client ?? await createGitHubClient({ env, signal }), { threadId });
}

/** The answer of the rate limit API. */
export async function readRateLimit({ env }: Runtime = {}): Promise<unknown> {
  return getRateLimit(await createGitHubClient({ env }));
}

export const COMMIT_RUN_LIMIT = 100;

/** The GitHub Actions workflow runs of one commit. COMMIT_RUN_LIMIT entries can mean a cut list. */
export async function listCommitRuns({ repo, commit }: { repo: string; commit: string }, runtime: Runtime = {}) {
  const { client, target } = await open(repo, runtime);
  const runs = await listCommitWorkflowRuns(client, { ...target, ref: commit, limit: COMMIT_RUN_LIMIT });
  return runs.map(({ name, status, conclusion }) => ({ name, status, conclusion }));
}

/** The login of the token's user, as `GET /user` answers it. */
export async function readViewer({ env = process.env, client, signal }: ReadRuntime = {}): Promise<any> {
  return getViewer(client ?? await createGitHubClient({ env, signal }));
}

/** The `pullRequest` node that a caller's query over `owner`, `name` and `pr` selects. The query must select no comment or review text. */
export async function queryPrNode({ repo, pr, query }: Target & { query: string }, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return queryPullRequest(client, { ...target, pr: Number(pr), query });
}

/** The runs of one workflow file for a commit (at most 100), in the field names of `gh run list --json`. */
export async function readWorkflowFileRuns({ repo, workflow, headSha }: { repo: string; workflow: string; headSha: string }, runtime: ReadRuntime = {}) {
  const { client, target } = await counted(repo, runtime);
  return listWorkflowFileRuns(client, { ...target, workflow, ref: headSha });
}
