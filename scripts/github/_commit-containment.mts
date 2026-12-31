import "@dev-loops/core/config/gh-settings";
import { compareCommits } from "@dev-loops/core/github/ci-reads";

// GATE-EXEC-FIXER-DISPOSITION-BOUNDARY containment primitive: is a fixing
// commit provably part of the observed PR head's history? A SHA alone is
// never evidence (Non-goals: "treating a commit SHA without remote/head-
// containment verification as evidence") — only this injected fact may
// authorize the reply/resolve steps in fixer-disposition.mts's evaluator.
//
// One compare read `{commitSha}...{headSha}`, reusing the same compare-status
// pattern as _copilot-convergence-carry.mjs. GitHub's compare status describes HEAD relative to
// BASE (base=commitSha, head=headSha here):
//   - "identical": commitSha === headSha (trivially contained)
//   - "ahead": headSha has additional commits beyond commitSha, i.e. commitSha
//     IS an ancestor of headSha — contained
//   - "behind": headSha is an ancestor of commitSha instead (the alleged
//     fixing commit is not yet reachable from the observed head) — NOT contained
//   - "diverged": neither is an ancestor of the other — NOT contained
// Fails closed (not-contained, retryable) on any API error or unexpected
// payload — an uncertain answer must never read as contained. Both retryable returns call `onUnread`.
export async function isCommitContainedByHead(
  { repo, commitSha, headSha, requireAhead = false }: { repo: string; commitSha: string; headSha: string; requireAhead?: boolean },
  { env = process.env, runChild, onUnread }: { env?: NodeJS.ProcessEnv; runChild?: any; onUnread?: () => void } = {},
) {
  let payload: any;
  try {
    payload = await compareCommits({ repo, base: commitSha, head: headSha }, { env, runChild });
  } catch (error) {
    onUnread?.();
    return {
      contained: false,
      reason: `compare read failed: ${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    };
  }
  const status = payload?.status;
  if (status === "ahead" || status === "identical" && !requireAhead) {
    return { contained: true, reason: null, retryable: false };
  }
  if (status === "behind" || status === "diverged") {
    return {
      contained: false,
      reason: `commit ${commitSha} is not contained by head ${headSha} (compare status: ${status})`,
      retryable: false,
    };
  }
  onUnread?.();
  return { contained: false, reason: `unexpected compare status: ${JSON.stringify(status)}`, retryable: true };
}

/**
 * Build a { commitSha: contained } map for a list of unique commit SHAs
 * against one observed PR head. One compare call per unique SHA.
 */
export async function buildContainmentMap(commitShas: Iterable<string>, { repo, headSha }: { repo: string; headSha: string }, runtime: { env?: NodeJS.ProcessEnv } = {}) {
  const containment: Record<string, boolean> = {};
  for (const commitSha of new Set(commitShas)) {
    const result = await isCommitContainedByHead({ repo, commitSha, headSha }, runtime);
    containment[commitSha] = result.contained;
  }
  return containment;
}
