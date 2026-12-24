#!/usr/bin/env node
/**
 * PostToolUse AskUserQuestion hook (MERGE-ASK-APPROVAL, ADR 0315).
 *
 * A yes answer to the approval question ("Approve merge of <repo> PR #<n> at head <sha> with
 * patch-id <id>?", options exactly Yes and No) is the operator's per-merge approval. The harness,
 * not an agent, writes the signed record and posts the marked `approve merge` comment. Never
 * blocks: always exits 0, and tells the model the outcome through `additionalContext`.
 * A yes to the round-grant question (GATE-EXEC-CAP-BRAKES) writes the same kind of signed record and posts nothing.
 * A yes to the light-track question (GATE-EXEC-PROPORTIONALITY) writes the same kind of signed record for an open target and posts one `approve light-track` audit comment on it.
 * A yes to the Copilot disposition question (COPILOT-STATE-BODY-DISPOSITION-RECORD, ADR 3300) posts the `operator` marker comment and writes no record.
 * `DEVLOOPS_GH_COMMAND` replaces `gh` so tests run a stub, only when `DEVLOOPS_APPROVAL_TEST_MODE` is "1".
 */
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { readHookInput } from "./_hook-io.mjs";
import { hasHookCommitQuestion, hookCommitOutcome, resolveMainCheckout } from "./_ask-hook-commit.mjs";
import { extractYesApproval, extractYesGrant, extractYesLightTrack, classifyApprovalOutcome, classifyGrantOutcome, classifyLightTrackOutcome, writeApprovalRecord, approvalDir, buildApprovalComment, buildLightTrackComment, GRANT_OPTIONS_TEXT, GRANT_QUESTION_TEMPLATE, LIGHT_TRACK_OPTIONS_TEXT, LIGHT_TRACK_QUESTION_TEMPLATE, ASK_APPROVAL_RECOVERY, ASK_APPROVAL_KEY_RECOVERY, ASK_APPROVAL_NO_DIALOG_RECOVERY, extractYesCopilotDisposition, classifyCopilotDispositionOutcome, buildCopilotDispositionComment, COPILOT_DISPOSITION_OPTIONS_TEXT, COPILOT_DISPOSITION_QUESTION_TEMPLATE } from "./_ask-merge-approval.mjs";

// A hook imports only node: modules and its own hook files; a test asserts this equals GRANT_KEY_RECOVERY_TEXT in review-round-cap.mjs.
const GRANT_KEY_RECOVERY_TEXT = "After the key fix, ask the grant question again (not the merge approval question), and run the script that printed the refusal where it can read the approval directory.";

const tell = (additionalContext) => process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } })}\n`);

const input = readHookInput();
const approval = extractYesApproval(input);
const grant = extractYesGrant(input);
const grantOutcome = classifyGrantOutcome(input);
const GRANT_ASK_AGAIN = `Ask the operator \`${GRANT_QUESTION_TEMPLATE}\` with ${GRANT_OPTIONS_TEXT}, the facts filled in from the refusal.`;
const lightTrack = extractYesLightTrack(input);
const lightTrackOutcome = classifyLightTrackOutcome(input);
const LIGHT_TRACK_ASK_AGAIN = `Ask the operator \`${LIGHT_TRACK_QUESTION_TEMPLATE}\` with ${LIGHT_TRACK_OPTIONS_TEXT}, for an open target.`;
const disposition = extractYesCopilotDisposition(input);
const dispositionOutcome = classifyCopilotDispositionOutcome(input);
const DISPOSITION_ASK_AGAIN = `Ask the operator \`${COPILOT_DISPOSITION_QUESTION_TEMPLATE}\` with ${COPILOT_DISPOSITION_OPTIONS_TEXT}, the facts filled in from \`copilotBodyDispositionRequired.question\`.`;
// The binary override applies only under the test flag, like the directory override: an agent-set variable cannot swap the poster.
const ghBinary = () => (process.env.DEVLOOPS_APPROVAL_TEST_MODE === "1" && process.env.DEVLOOPS_GH_COMMAND ? process.env.DEVLOOPS_GH_COMMAND : "gh");
const runGh = (args) => execFileSync(ghBinary(), args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, encoding: "utf8" });

/** Refuse a target that is closed, or whose number is a PR when the question says issue (or the reverse). The issues endpoint answers for both kinds. */
function assertLightTrackTarget({ repo, targetType, pr }) {
  const [state, isPr] = runGh(["api", `repos/${repo}/issues/${pr}`, "--jq", '"\\(.state) \\(.pull_request != null)"']).trim().split(" ");
  if (state !== "open") throw new Error(`${repo} ${targetType} #${pr} is not open`);
  if ((isPr === "true") !== (targetType === "PR")) throw new Error(`#${pr} in ${repo} is ${isPr === "true" ? "a PR, not an issue" : "an issue, not a PR"}`);
}
// HOOK-COMMIT-ASK-APPROVAL (ADR 4002): a yes to the hook commit question commits the approved hook diff.
if (hasHookCommitQuestion(input)) {
  let outcome;
  try { outcome = hookCommitOutcome(input, { mainCheckout: resolveMainCheckout(process.env.CLAUDE_PROJECT_DIR || process.cwd()) }); } catch (error) {
    outcome = `HOOK-COMMIT-ASK-APPROVAL: nothing committed (${error?.message ?? error}). Run the proposal again from the main checkout.`;
  }
  tell(outcome);
} else if (grant) {
  // GATE-EXEC-CAP-BRAKES: the signed record is the only record of a round grant. No comment is posted and no record id is printed.
  try {
    writeApprovalRecord({ approval: grant, session: input?.session_id ?? null }, process.env);
    tell(`GATE-EXEC-CAP-BRAKES: round grant recorded for ${grant.gate} round ${grant.round} of ${grant.repo}#${grant.pr} at head ${grant.headSha}. It opens that one round on this machine; the next round needs a new grant.`);
  } catch (error) {
    tell(`GATE-EXEC-CAP-BRAKES: round grant not recorded (${error?.message ?? error}). ${error?.keyProblem ? `${ASK_APPROVAL_KEY_RECOVERY} ${GRANT_KEY_RECOVERY_TEXT}` : GRANT_ASK_AGAIN}`);
  }
} else if (lightTrack) {
  // GATE-EXEC-PROPORTIONALITY: the signed record and the audit comment are the light-track grant. No record id is printed and the comment names none.
  let step = "write";
  let recordId = null;
  try {
    assertLightTrackTarget(lightTrack);
    ({ id: recordId } = writeApprovalRecord({ approval: lightTrack, session: input?.session_id ?? null }, process.env));
    step = "post";
    runGh([lightTrack.targetType === "PR" ? "pr" : "issue", "comment", String(lightTrack.pr), "--repo", lightTrack.repo, "--body", buildLightTrackComment(lightTrack)]);
    tell(`GATE-EXEC-PROPORTIONALITY: light track recorded for ${lightTrack.repo} ${lightTrack.targetType} #${lightTrack.pr} and the audit comment posted.`);
  } catch (error) {
    // A record without its audit comment would be a live grant, so a failed post removes the record the write just made.
    let removal = "";
    if (step === "post" && recordId) {
      try { rmSync(path.join(approvalDir(process.env), `${recordId}.json`), { force: true }); removal = " The record was removed, but the audit comment may still exist on the target. Check the target before asking again."; } catch (rmError) { removal = ` A record remains on this machine (${rmError?.code ?? "removal failed"}).`; }
    }
    tell(`GATE-EXEC-PROPORTIONALITY: light track not recorded: the ${step} step failed (${error?.message ?? error}).${removal} ${error?.keyProblem ? ASK_APPROVAL_KEY_RECOVERY : LIGHT_TRACK_ASK_AGAIN}`);
  }
} else if (disposition) {
  // COPILOT-STATE-BODY-DISPOSITION-RECORD: the posted marker is the only record (ADR 3300). No signed record: no reader verifies one.
  try {
    runGh(["pr", "comment", String(disposition.pr), "--repo", disposition.repo, "--body", buildCopilotDispositionComment(disposition)]);
    tell(`COPILOT-STATE-BODY-DISPOSITION-RECORD: posted the operator disposition for review ${disposition.reviewId} on ${disposition.repo}#${disposition.pr} at head ${disposition.headSha}.`);
  } catch (error) {
    tell(`COPILOT-STATE-BODY-DISPOSITION-RECORD: the post of the operator disposition failed (${error?.message ?? error}). The marker comment may still exist on the PR. Check the PR first. A present marker for this review and head means the disposition is recorded. Otherwise: Ask the operator the question again.`);
  }
} else if (approval) {
  try {
    // The real process env, so the hook resolves the same directory as the merge verifier (the test override never applies here).
    const { id } = writeApprovalRecord({ approval, session: input?.session_id ?? null }, process.env);
    const body = buildApprovalComment({ id, headSha: approval.headSha, patchId: approval.patchId });
    runGh(["pr", "comment", String(approval.pr), "--repo", approval.repo, "--body", body]);
    tell(`MERGE-ASK-APPROVAL: recorded the yes answer and posted the approve-merge line for ${approval.repo}#${approval.pr} at head ${approval.headSha}.`);
  } catch (error) {
    tell(`MERGE-ASK-APPROVAL: could not record or post the approval (${error?.message ?? error}). ${error?.keyProblem ? ASK_APPROVAL_KEY_RECOVERY : ASK_APPROVAL_RECOVERY}`);
  }
} else if (grantOutcome !== null) {
  const reasons = {
    declined: "the operator declined the grant, so the round stays refused. Do not ask again; report the decline and wait for the operator",
    unknown_shape: "the AskUserQuestion payload has no string answer for the grant question, so asking again cannot help",
    near_miss: `the question does not equal the grant template. ${GRANT_ASK_AGAIN}`,
    other: `the answer was not exactly "Yes" to a grant question whose options are exactly Yes and No (single select). ${GRANT_ASK_AGAIN}`,
  };
  tell(`GATE-EXEC-CAP-BRAKES: round grant not recorded: ${reasons[grantOutcome]}.`);
} else if (lightTrackOutcome !== null) {
  const reasons = {
    declined: "the operator declined the light track, so the PR runs the full gates. Do not ask again; report the decline and wait for the operator",
    unknown_shape: "the AskUserQuestion payload has no string answer for the light-track question, so asking again cannot help",
    near_miss: `the question does not equal the light-track template. ${LIGHT_TRACK_ASK_AGAIN}`,
    other: `the answer was not exactly "Yes" to a light-track question whose options are exactly Yes and No (single select). ${LIGHT_TRACK_ASK_AGAIN}`,
  };
  tell(`GATE-EXEC-PROPORTIONALITY: light track not recorded: ${reasons[lightTrackOutcome]}.`);
} else if (dispositionOutcome !== null) {
  const reasons = {
    declined: "the operator declined the disposition, so the finding stays blocking. Do not ask again; report the decline and wait for the operator",
    unknown_shape: "the AskUserQuestion payload has no string answer for the disposition question, so asking again cannot help",
    near_miss: `the question does not equal the disposition template. ${DISPOSITION_ASK_AGAIN}`,
    other: `the answer was not exactly "Yes" to a disposition question whose options are exactly Yes and No (single select). ${DISPOSITION_ASK_AGAIN}`,
  };
  tell(`COPILOT-STATE-BODY-DISPOSITION-RECORD: nothing posted: ${reasons[dispositionOutcome]}.`);
} else {
  const outcome = classifyApprovalOutcome(input);
  if (outcome === "declined") {
    tell("MERGE-ASK-APPROVAL: the operator declined the approval. No approval recorded and the merge stays blocked. Do not ask the approval question again; report the decline and wait for the operator.");
  } else if (outcome === "unknown_shape") {
    tell(`MERGE-ASK-APPROVAL: no approval recorded. The AskUserQuestion payload has an unknown shape (tool_response.answers is not an object with a string answer for the approval question), so asking again cannot help. ${ASK_APPROVAL_NO_DIALOG_RECOVERY}`);
  } else if (outcome === "near_miss") {
    tell(`MERGE-ASK-APPROVAL: no approval recorded. The question names a merge approval for a PR but does not equal the approval template, so the hook did not read the answer. If the operator declined, report the decline and do not ask again. ${ASK_APPROVAL_RECOVERY}`);
  } else if (outcome === "other") {
    tell(`MERGE-ASK-APPROVAL: no approval recorded. The answer was not exactly "Yes" to an approval question whose options are exactly Yes and No (single select). ${ASK_APPROVAL_RECOVERY}`);
  }
}
process.exitCode = 0;
