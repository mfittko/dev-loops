// GENERATED from packages/core/src/github/ask-question-texts.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/** The texts of the operator questions: each question, its printed template and its fixed options. */

/** The one question text the orchestrator asks. Names every fact the record binds. The patch-id is optional: the merge check prints none when the head lacks the base tip. */
export function buildApprovalQuestion({ repo, pr, headSha, patchId = null }) {
  return `Approve merge of ${repo} PR #${pr} at head ${headSha}${patchId ? ` with patch-id ${patchId}` : ""}?`;
}

/** The grant question as the docs and refusals print it, and its fixed options. */
export const GRANT_QUESTION_TEMPLATE = "Grant <draft_gate|pre_approval_gate> round <r> for <owner/name> PR #<n> at head <40-hex>?";
export const GRANT_OPTIONS_TEXT = "the options `Yes` (description `Grant this round`) and `No` (description `Do not grant`), single select, with no other option field";

/** The one question that grants one past-cap round of one gate on one PR head (GATE-EXEC-CAP-BRAKES). `round` is the countCapRounds value the refusal names. */
export function buildGrantQuestion({ gate, round, repo, pr, headSha }) {
  return `Grant ${gate} round ${round} for ${repo} PR #${pr} at head ${headSha}?`;
}

/** The light-track question as the docs and refusals print it, and its fixed options. */
export const LIGHT_TRACK_QUESTION_TEMPLATE = "Approve light track for <owner/name> <issue|PR> #<n>?";
export const LIGHT_TRACK_OPTIONS_TEXT = "the options `Yes` (description `Approve the light track`) and `No` (description `Do not approve`), single select, with no other option field";

/** The one question that grants the light gate track to one issue or PR (GATE-EXEC-PROPORTIONALITY). It binds no head, so the grant outlives pushes. `pr` is the target number, issue or PR, because the record field has that name. */
export function buildLightTrackQuestion({ repo, targetType, pr }) {
  return `Approve light track for ${repo} ${targetType} #${pr}?`;
}

/** The Copilot disposition question as the docs and refusals print it, and its fixed options. */
export const COPILOT_DISPOSITION_QUESTION_TEMPLATE = "Approve Copilot body disposition for <owner/name> PR #<n> review <review-id> at head <40-hex>?";
export const COPILOT_DISPOSITION_OPTIONS_TEXT = "the options `Yes` (description `Record the operator disposition`) and `No` (description `Do not record`), single select, with no other option field";

/** The one question that decides a Copilot body finding without a fix (COPILOT-STATE-BODY-DISPOSITION-RECORD). `reviewId` is the review's GraphQL node id. */
export function buildCopilotDispositionQuestion({ repo, pr, reviewId, headSha }) {
  return `Approve Copilot body disposition for ${repo} PR #${pr} review ${reviewId} at head ${headSha}?`;
}

/** The hook diff question as the docs and refusals print it, and its fixed options. */
export const HOOK_DIFF_QUESTION_TEMPLATE = "Approve hook diff of <owner/name> PR #<n> in tmp/hook-diffs/<64-hex>.diff?";
export const HOOK_DIFF_OPTIONS_TEXT = "the options `Yes` (description `Approve this hook diff`) and `No` (description `Do not approve`), single select, with no other option field";

/** The diff file of a hook diff, below the main checkout and named by the sha256 of its bytes. */
export const hookDiffPath = (digest) => `tmp/hook-diffs/${digest}.diff`;

/** The one question that approves the hook diff of one PR. It binds the content through `digest` and no head, so a commit on other paths keeps the approval. */
export function buildHookDiffQuestion({ repo, pr, digest }) {
  return `Approve hook diff of ${repo} PR #${pr} in ${hookDiffPath(digest)}?`;
}

// The operator sees the option text, so the agent may not reword it: each option carries exactly a label and its fixed description.
export const OPTION_DESCRIPTIONS = { Yes: "Approve this merge", No: "Do not merge" };
export const GRANT_OPTION_DESCRIPTIONS = { Yes: "Grant this round", No: "Do not grant" };
export const LIGHT_TRACK_OPTION_DESCRIPTIONS = { Yes: "Approve the light track", No: "Do not approve" };
export const COPILOT_OPTION_DESCRIPTIONS = { Yes: "Record the operator disposition", No: "Do not record" };
export const HOOK_DIFF_OPTION_DESCRIPTIONS = { Yes: "Approve this hook diff", No: "Do not approve" };
