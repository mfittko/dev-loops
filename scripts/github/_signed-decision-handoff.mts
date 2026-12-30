import { setTimeout as delay } from "node:timers/promises";
import { filterAskApprovalComments } from "@dev-loops/core/github/ask-merge-approval";
import { ghJson } from "@dev-loops/core/github/gh";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { isValidGithubLogin, projectSubmittedReviewFacts, toReviewFact, verifyFreshHumanApproval } from "@dev-loops/core/loop/merge-approval";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import { flattenPaginatedSlurp } from "./post-gate-findings.mts";
import { waitWithHeartbeat } from "./_watch-heartbeat.mts";

/** The target of one approval watch. */
type DecisionTarget = { repo: string; pr: number; operation: string; headSha: string; baseSha: string; owner: string; patchId: string | null };
type Decision = { satisfied?: boolean; reason?: string; recovery?: string };
type ReadDecision = (target: DecisionTarget, read: (args: string[]) => any, env: NodeJS.ProcessEnv, deps: { filterComments?: typeof filterAskApprovalComments; verifyApproval?: typeof verifyFreshHumanApproval }) => Promise<Decision>;

export function buildDecisionHandoff({ repo, pr, operation, owner, title, headSha, baseSha, patchId = null, sizeClass, mergeClass, recovery }: { repo: string; pr: number | string; operation: string; owner?: string | null; title?: string | null; headSha: string; baseSha?: string | null; patchId?: string | null; sizeClass?: string | null; mergeClass?: string | null; recovery?: string | null }) {
  const ready = operation === "ready";
  const text = [
    `PR: https://github.com/${repo}/pull/${pr}`,
    ready ? "Operation: Mark ready for review" : "Operation: Merge the ready PR",
    ready ? "Purpose: Owner decision on the change to standing authorizations before draft exit."
      : "Purpose: Fresh owner consent for this PR's merge.",
    ...(title ? [`PR title: ${title.replace(/\s+/gu, " ").trim()}`] : []),
    owner ? `Required approver: ${owner}` : "Resolve the required approver in the preflight.",
    `Head: ${headSha}`,
    baseSha ? `Base tip: ${baseSha}` : "Resolve the current base tip in the preflight.",
    ...(patchId ? [`Patch ID: ${patchId}`] : []),
    ...(sizeClass ? [`Size outcome: ${sizeClass}`] : []),
    ...(mergeClass ? [`Merge class: ${mergeClass}`] : []),
    recovery,
    ready ? "This draft needs a ready-specific consent route whose evidence the ready gate accepts."
      : "Use the existing merge question only in a verified alternate after rechecking these facts.",
  ].filter(Boolean).join("\n");
  const watch = normalizeFullHeadSha(headSha) && normalizeFullHeadSha(baseSha) && isValidGithubLogin(owner)
    ? [repo, pr, operation, headSha, baseSha, owner, patchId].filter(Boolean).join(",")
    : null;
  return { text, watch };
}

export function parseDecisionWatch(value: string): DecisionTarget {
  const [repo, rawPr, operation, rawHead, rawBase, owner, rawPatch, ...extra] = value.split(",");
  parseRepoSlug(repo!); // cast: `split` returns at least one part.
  const pr = Number(rawPr);
  if (!Number.isSafeInteger(pr) || pr < 1 || String(pr) !== rawPr) {
    throw new Error("The approval watch requires the PR number from the current gate preflight.");
  }
  const headSha = normalizeFullHeadSha(rawHead);
  const baseSha = normalizeFullHeadSha(rawBase);
  const patchId = rawPatch === undefined ? null : normalizeFullHeadSha(rawPatch);
  if (!headSha || !baseSha || (rawPatch !== undefined && patchId?.length !== 40)) {
    throw new Error("The approval watch requires a full head and base SHA and a full patch ID if present.");
  }
  // cast: a missing part fails a test below (`repo!`, `operation!`, `owner!`).
  if (!["ready", "merge"].includes(operation!) || !isValidGithubLogin(owner) || extra.length
      || (operation === "ready" && patchId)) {
    throw new Error("Use the approval watch value from the current gate preflight.");
  }
  return { repo, pr, operation, headSha, baseSha, owner, patchId } as { repo: string; pr: number; operation: string; headSha: string; baseSha: string; owner: string; patchId: typeof patchId }; // cast: the test above refuses a missing part.
}

async function readFreshDecision({ repo, pr, operation, headSha, patchId, owner }: DecisionTarget, read: (args: string[]) => any, env: NodeJS.ProcessEnv, {
  filterComments = filterAskApprovalComments, verifyApproval = verifyFreshHumanApproval,
}: Parameters<ReadDecision>[3]) {
  const list = async (suffix: string) => flattenPaginatedSlurp(await read(
    ["api", "--paginate", "--slurp", `repos/${repo}/${suffix}?per_page=100`],
  ));
  const apiReviews = await list(`pulls/${pr}/reviews`);
  const reviews = operation === "merge" ? projectSubmittedReviewFacts(apiReviews) : apiReviews.map(toReviewFact);
  const allComments = await list(`issues/${pr}/comments`);
  const filtered = filterComments({ comments: allComments, repo, pr, currentHeadSha: headSha, currentPatchId: patchId, env });
  if (!filtered.codexRecovery) throw new Error("The consuming reader no longer reports signed enforcement in Codex.");
  const comments = filtered.comments.map((comment: any) => ({ login: comment?.user?.login, type: comment?.user?.type, body: comment?.body }));
  const decision = verifyApproval({ approvedBy: owner, currentHeadSha: headSha, currentPatchId: patchId, reviews, comments });
  return { satisfied: decision.satisfied, reason: filtered.refusals.join(" "), recovery: filtered.codexRecovery };
}

export async function watchSignedDecision(target: DecisionTarget, {
  env = process.env, ghCommand = "gh", runChild, readImpl = ghJson, readDecision = readFreshDecision,
  now = () => performance.now(), delayImpl = delay, timeoutMs = 45_000, pollIntervalMs = 10_000,
  filterComments, verifyApproval,
}: {
  env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: NonNullable<Parameters<typeof ghJson>[1]>["runChild"]; readImpl?: typeof ghJson; readDecision?: ReadDecision;
  now?: () => number; delayImpl?: typeof delay; timeoutMs?: number; pollIntervalMs?: number;
  filterComments?: typeof filterAskApprovalComments; verifyApproval?: typeof verifyFreshHumanApproval;
} = {}) {
  const { repo, pr, headSha, baseSha, owner, operation } = target;
  const watchStartedAtMs = now();
  const remaining = () => watchStartedAtMs + timeoutMs - now();
  const preflight = "Re-run startup and the applicable preflight on current PR facts before proceeding.";
  let latest: Decision | undefined;
  const timeout = (detail?: string) => ({
    status: "timeout",
    reason: [
      `No accepted evidence from ${owner} was observable for PR #${pr} at ${headSha} before the approval wait ended.`,
      latest?.reason, detail,
    ].filter(Boolean).join(" "),
    recovery: [latest?.recovery, preflight].filter(Boolean).join(" "),
  });
  const assertTime = () => {
    if (remaining() <= 0) throw Object.assign(new Error("Approval wait timed out."), { code: "GH_TIMEOUT" });
  };
  const read = async (args: string[]) => {
    assertTime();
    const result = await readImpl(args, { env, ghCommand, runChild, timeoutMs: Math.ceil(remaining()), remainingMs: remaining });
    assertTime();
    return result;
  };
  const checkTarget = async () => {
    const facts = await read(["pr", "view", String(pr), "--repo", repo, "--json", "state,headRefOid,baseRefOid,isDraft"]);
    if (facts?.state === "MERGED") return { status: "completed", state: "MERGED" };
    if (facts?.state === "CLOSED") return {
      status: "blocked", reason: "The PR is closed.",
      recovery: "Stop waiting for this request. Re-run startup if the PR reopens.",
    };
    const liveHead = normalizeFullHeadSha(facts?.headRefOid);
    const liveBase = normalizeFullHeadSha(facts?.baseRefOid);
    if (facts?.state !== "OPEN" || typeof facts.isDraft !== "boolean" || !liveHead || !liveBase) {
      return { status: "blocked", reason: "The current PR state, head or base tip could not be verified.", recovery: preflight };
    }
    if (operation === "ready" && !facts.isDraft) return { status: "completed", state: "READY" };
    if (liveHead !== headSha || liveBase !== baseSha || (operation === "merge" && facts.isDraft)) {
      return { status: "stale", headSha: liveHead, baseSha: liveBase };
    }
    return null;
  };

  for (let attempt = 1; remaining() > 0; attempt++) {
    try {
      const state = await checkTarget();
      if (state) return state;
      latest = await readDecision(target, read, env, { filterComments, verifyApproval });
      assertTime();
      if (latest?.satisfied) return await checkTarget() ?? { status: "observed" };
    } catch (error: any) {
      if (remaining() <= 0) return timeout();
      if (error?.code === "GH_TIMEOUT") return timeout(error.message);
      return { status: "blocked", reason: error instanceof Error ? error.message : String(error), recovery: preflight };
    }
    await waitWithHeartbeat(Math.min(pollIntervalMs, remaining()), {
      attempt, attemptBudget: Math.ceil(timeoutMs / pollIntervalMs), watchStartedAtMs, timeoutMs, now, delayImpl,
    });
  }
  return timeout();
}
