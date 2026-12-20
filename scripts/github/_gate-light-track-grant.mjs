// The operator's light-track grant for one PR (GATE-EXEC-PROPORTIONALITY). Dispatch, the post-time check and the merge-time check each call
// `readLightTrack` only after `resolveGateDispatchMode` returned `over_threshold` and the lifted predicate (the grant assumed) returns inline, so an
// under-threshold PR and a PR stopped by another floor read nothing.
import { ghJson } from "@dev-loops/core/github/gh";
import {
  ASK_APPROVAL_KEY_RECOVERY,
  approvalKeyPresent,
  buildLightTrackComment,
  buildLightTrackQuestion,
  readLightTrackGrant,
} from "@dev-loops/core/github/ask-merge-approval";
import { isTrustedAssociation } from "@dev-loops/core/github/comment-trust";
import { extractLoneRefsIssue } from "@dev-loops/core/github/closing-ref-guard";
import { keepSameRepoClosingRefs } from "@dev-loops/core/github/issue-ops";

export const LIGHT_TRACK_PR_FIELDS = "body,closingIssuesReferences,isCrossRepository";

/**
 * The targets a grant can bind to for one PR, issue first. The PR itself always counts. Its one linked spec issue counts when it is the one
 * same-repo `closingIssuesReferences` entry, or, with no closing reference at all, the lone `Refs #<n> [slice: <id>]` line (the deferral flow
 * swaps `Closes` for it). Two linked issues and a closing reference to another repo leave the PR as the only target. A fork PR has none.
 * @returns {{ fork: boolean, targets: { targetType: "issue"|"PR", number: number }[] }}
 */
export function lightTrackTargets(prFacts, repo, pr) {
  if (prFacts?.isCrossRepository === true) return { fork: true, targets: [] };
  const all = Array.isArray(prFacts?.closingIssuesReferences) ? prFacts.closingIssuesReferences : [];
  const same = [...new Set((keepSameRepoClosingRefs(prFacts, repo).closingIssuesReferences ?? []).map((ref) => ref?.number).filter(Number.isInteger))];
  const issue = same.length === 1 ? same[0] : (all.length === 0 ? extractLoneRefsIssue(typeof prFacts?.body === "string" ? prFacts.body : "") : null);
  return { fork: false, targets: [...(issue ? [{ targetType: "issue", number: issue }] : []), { targetType: "PR", number: pr }] };
}

// The keyless trust predicate: a maintainer association and no bot, as the gate-evidence workflow trigger requires. A configured reviewer or bot grants nothing.
export const isLightTrackAuditAuthor = (comment) => isTrustedAssociation(comment?.author_association) && comment?.user?.type !== "Bot";

// The keyless input: the operator's two-line audit comment for exactly this target, from an author `isTrusted` accepts.
const isAuditComment = (comment, repo, target, isTrusted) => typeof comment?.body === "string" && isTrusted(comment)
  && comment.body.replace(/\r\n/gu, "\n").trim().toLowerCase() === buildLightTrackComment({ repo, targetType: target.targetType, pr: target.number }).toLowerCase();

// One complete paginated read; a failed page throws, so a partial read never counts.
const readComments = async (repo, number, run) => (await ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/comments?per_page=100`], run)).flat();

const GRANT_READ_TIMEOUT_MS = 30_000;

/**
 * Whether a verified light-track grant binds this PR. `boundary` is `dispatch`, `post` or `merge`. A keyed host (the ADR 0315 key exists) always
 * uses the keyed reader. A host without the key grants nothing at dispatch and post time; at merge time it accepts the trusted audit comment on a
 * bound target. `prComments` is the PR's complete REST comment list when the caller already holds it. `isTrusted` is the caller's
 * comment-trust predicate for a REST comment (an entry script that loaded the trust config passes it); without it the keyless read grants nothing.
 * @returns {Promise<{ granted: boolean, source: string|null, recovery: string|null }>}
 */
export async function readLightTrack({ repo, pr, boundary, env = process.env, ghCommand, runChild, prComments = null, isTrusted = null }) {
  const run = { env, ghCommand, timeoutMs: GRANT_READ_TIMEOUT_MS, ...(runChild ? { runChild } : {}) };
  const none = (recovery) => ({ granted: false, source: null, recovery });
  let fork;
  let targets;
  try {
    const facts = await ghJson(["pr", "view", String(pr), "--repo", repo, "--json", LIGHT_TRACK_PR_FIELDS], run);
    ({ fork, targets } = lightTrackTargets(facts, repo, pr));
  } catch (error) {
    return none(`the PR facts for the light-track grant could not be read (${error?.message ?? error}); rerun once \`gh pr view ${pr} --repo ${repo}\` succeeds`);
  }
  if (fork) return none("a fork PR takes the full gates: no light-track grant applies to it");
  const [first] = targets;
  const askAgain = `ask the light-track question${boundary === "merge" ? " again" : ""} for ${first.targetType} #${first.number}: "${buildLightTrackQuestion({ repo, targetType: first.targetType, pr: first.number })}" (options Yes and No, under Claude Code)`;
  const granted = (target) => ({ granted: true, source: `${target.targetType} #${target.number}`, recovery: null });
  if (approvalKeyPresent(env)) {
    for (const target of targets) {
      const read = readLightTrackGrant({ repo, targetType: target.targetType, number: target.number }, env);
      if (read.keyProblem) return none(`${read.keyProblem}. ${ASK_APPROVAL_KEY_RECOVERY}`);
      if (read.granted) return granted(target);
    }
    return none(askAgain);
  }
  if (boundary !== "merge" || typeof isTrusted !== "function") return none("this host holds no light-track key, so it reads no grant: run the gate on the host where the operator answers the light-track question, or use the full gates");
  try {
    for (const target of targets) {
      const comments = target.targetType === "PR" && Array.isArray(prComments) ? prComments : await readComments(repo, target.number, run);
      if (comments.some((comment) => isAuditComment(comment, repo, target, isTrusted))) return granted(target);
    }
  } catch (error) {
    return none(`the light-track audit comments could not be read completely (${error?.message ?? error}); rerun the check`);
  }
  return none(askAgain);
}
