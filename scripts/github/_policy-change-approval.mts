/**
 * Fresh human approval for a PR that changes the `.devloops`
 * `standingAuthorizations` block (ADR-TRIPWIRE-STANDING-WAIVER). Shared by
 * ready-for-review.mjs and pre-pr-ready-gate.mjs so the policy cannot be
 * widened under a standing merge authorization.
 */
import "@dev-loops/core/config/gh-settings"; // gh throttle pacing for these calls
import { flattenPaginatedSlurp, ghJson } from "@dev-loops/core/github/gh";
import { verifyFreshHumanApproval } from "@dev-loops/core/loop/merge-approval";
import { filterAskApprovalComments, ASK_APPROVAL_RECOVERY } from "@dev-loops/core/github/ask-merge-approval";

export const STANDING_AUTHORIZATIONS_TRIGGER = "standing-authorizations-change";

type AdrTripwire = { triggers?: { type?: string }[] } | null | undefined;

export const policyChangeApprovalRequired = (adrTripwire: AdrTripwire) =>
  Array.isArray(adrTripwire?.triggers) && adrTripwire.triggers.some((t) => t.type === STANDING_AUTHORIZATIONS_TRIGGER);

/**
 * @returns {Promise<{ required: boolean, satisfied: boolean, approvedBy?: string, via?: string|null, reason?: string|null, codexRecovery?: string }>}
 */
export async function verifyPolicyChangeApproval({ repo, pr, headSha, adrTripwire }: { repo: string; pr: number | string; headSha: string; adrTripwire: AdrTripwire }, { env, ghCommand = "gh", runChild }: NonNullable<Parameters<typeof ghJson>[1]> = {}) {
  if (!policyChangeApprovalRequired(adrTripwire)) return { required: false, satisfied: true };
  const read = (suffix: string) => ghJson(["api", "--paginate", "--slurp", `repos/${repo}/${suffix}?per_page=100`], { env, ghCommand, runChild });
  // GitHub logins are case-insensitive: take the canonical owner login from the API, not the --repo spelling.
  const approvedBy = (await ghJson(["api", `repos/${repo}`], { env, ghCommand, runChild }))?.owner?.login ?? repo.split("/")[0];
  const reviews = flattenPaginatedSlurp(await read(`pulls/${pr}/reviews`));
  const comments = flattenPaginatedSlurp(await read(`issues/${pr}/comments`));
  // One approval rule for every reader: a hook-marked or (with the hook key) any approve-merge comment counts only with its harness record (MERGE-ASK-APPROVAL).
  const askApproval = filterAskApprovalComments({ comments, repo, pr: Number(pr), currentHeadSha: headSha, env });
  const result = verifyFreshHumanApproval({ approvedBy, currentHeadSha: headSha, reviews, comments: askApproval.comments });
  if (!result.satisfied && askApproval.codexRecovery) {
    return { required: true, approvedBy, ...result, reason: askApproval.refusals.join(" ") || null, codexRecovery: askApproval.codexRecovery };
  }
  return { required: true, approvedBy, ...result, ...(result.satisfied || askApproval.refusals.length === 0 ? {} : { reason: [result.reason, ...askApproval.refusals].filter(Boolean).join(" ") }) };
}

export function policyChangeApprovalRefusal({ pr, headSha, approval }: { pr: number | string; headSha: string; approval: { approvedBy?: string; reason?: string | null; codexRecovery?: string } }) {
  if (approval.codexRecovery) {
    return [
      `PR #${pr} changes the .devloops standingAuthorizations block and needs fresh approval from the repo owner (${approval.approvedBy}) at head ${headSha} before ready.`,
      approval.codexRecovery,
      approval.reason,
    ].filter(Boolean).join(" ");
  }
  return (
    `PR #${pr} changes the .devloops standingAuthorizations block and cannot become ready without a fresh human approval at the current head ${headSha.slice(0, 7)}: ` +
    `${approval.reason ?? "no approval found"}. The repo owner (${approval.approvedBy}) must leave an APPROVED review, or answer the approval question under Claude Code (MERGE-ASK-APPROVAL: ${ASK_APPROVAL_RECOVERY}), or, on a machine without the hook key, leave an \`approve merge ${headSha}\` comment.`
  );
}
