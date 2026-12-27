/**
 * Raw CI reads. This module imports only the GitHub transport; callers apply dev-loops check names and classification.
 */
import {
  getPullRequestCheckRollup,getPullRequestHeadSha, listCommitCheckRuns, listCommitCheckSuites,
  listCommitStatuses, listCommitWorkflowRuns,
} from "./ci-issue-transport.mjs";
import { isRateLimitError } from "./gh.mjs";
import { open } from "./issue-reads.mjs";

/** @typedef {import("./issue-reads.mjs").Runtime} Runtime */

// null when GitHub did not give a usable answer: an HTTP or network failure, or a page without the list. An error
// with a `code` (rate limit, refusal, pacing) is thrown.
const listOrNull = (read) => read.catch((error) => {
  if (error.code) throw error;
  return null;
});

/**
 * Every check run and commit status of one head SHA. A list is null when its read failed or a page has no list.
 * A rate limit or a missing login is thrown.
 */
export async function readHeadCi({ repo, headSha }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  const commit = { ...target, ref: headSha };
  const [checkRuns, statuses] = await Promise.all([
    listOrNull(listCommitCheckRuns(client, commit)),
    listOrNull(listCommitStatuses(client, commit)),
  ]);
  return { checkRuns, statuses };
}

/** Every check suite of one head SHA, or null under the same conditions as the `readHeadCi` lists. */
export async function readHeadCheckSuites({ repo, headSha }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return listOrNull(listCommitCheckSuites(client, { ...target, ref: headSha }));
}

/**
 * The PR head and its status check rollup. A rate-limited GraphQL read falls back to the REST pulls endpoint, which
 * has no rollup: only then is `statusCheckRollup` null (expected checks unknown).
 */
export async function readPrHead({ repo, pr }, runtime = {}) {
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

/** The GitHub Actions workflow runs of one commit. 100 entries can mean a cut list. */
export async function listCommitRuns({ repo, commit }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return listCommitWorkflowRuns(client, { ...target, ref: commit, limit: 100 });
}
