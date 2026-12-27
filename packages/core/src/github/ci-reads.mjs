/**
 * Raw CI reads. This module imports only the gh transport; callers apply dev-loops check names and classification.
 */
import { runChild as defaultRunChild } from "./run-child.mjs";
import { ghJson, isRateLimitError } from "./gh.mjs";

// `gh api --paginate --slurp` prints an array of page payloads; a single
// payload object is also accepted. Returns the merged `key` array, or null
// when the call failed, the JSON is invalid or any page lacks the list.
function mergePagedArray(result, key) {
  if (result.code !== 0) return null;
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const pages = Array.isArray(payload) ? payload : [payload];
  if (pages.length === 0 || !pages.every((p) => Array.isArray(p?.[key]))) return null;
  return pages.flatMap((p) => p[key]);
}

/**
 * Every check run and commit status of one head SHA. A list is null when gh exited non-zero, the JSON is invalid or a
 * page has no list. A runner rejection (RATE_LIMITED, spawn error) is thrown.
 */
export async function readHeadCi({ repo, headSha }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const [checkRunsResult, statusesResult] = await Promise.all([
    runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/commits/${headSha}/check-runs?per_page=100`], env), // spawn-timeout:allow no timeout: a killed read would return null, the same as a failed call
    runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/commits/${headSha}/status?per_page=100`], env), // spawn-timeout:allow no timeout: a killed read would return null, the same as a failed call
  ]);
  return {
    checkRuns: mergePagedArray(checkRunsResult, "check_runs"),
    statuses: mergePagedArray(statusesResult, "statuses"),
  };
}

/** Every check suite of one head SHA, or null under the same conditions as the `readHeadCi` lists. */
export async function readHeadCheckSuites({ repo, headSha }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const result = await runChild(ghCommand, ["api", "--paginate", "--slurp", `repos/${repo}/commits/${headSha}/check-suites?per_page=100`], env); // spawn-timeout:allow no timeout: a killed read would return null, the same as a failed call
  return mergePagedArray(result, "check_suites");
}

/**
 * The PR head and its status check rollup. A rate-limited GraphQL read falls back to the REST pulls endpoint, which
 * has no rollup: only then is `statusCheckRollup` null (expected checks unknown).
 */
export async function readPrHead({ repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  let headSha;
  let statusCheckRollup = null;
  try {
    const payload = await ghJson(
      ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,statusCheckRollup"],
      { env, ghCommand, runChild },
    );
    headSha = typeof payload.headRefOid === "string" ? payload.headRefOid.trim() : "";
    statusCheckRollup = Array.isArray(payload.statusCheckRollup) ? payload.statusCheckRollup : [];
  } catch (error) {
    if (!isRateLimitError(error)) throw error;
    // A failed REST read surfaces the original rate-limit error so the caller's wait path engages.
    const rest = await ghJson(["api", `repos/${repo}/pulls/${pr}`], { env, ghCommand, runChild }).catch(() => { throw error; });
    headSha = typeof rest?.head?.sha === "string" ? rest.head.sha.trim() : "";
  }
  if (headSha.length === 0) {
    throw new Error("Missing required PR facts: headRefOid");
  }
  return { headSha, statusCheckRollup };
}

/** The GitHub Actions workflow runs of one commit as printed. 100 entries can mean a cut list. */
export async function listCommitRuns({ repo, commit }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const runs = await ghJson(
    ["run", "list", "--repo", repo, "--commit", commit, "--limit", "100", "--json", "name,status,conclusion"],
    { env, ghCommand, runChild, label: "gh run list" },
  );
  if (!Array.isArray(runs)) {
    throw new Error("gh run list did not return a JSON array");
  }
  return runs;
}
