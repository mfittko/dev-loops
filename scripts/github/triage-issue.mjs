#!/usr/bin/env node
/**
 * `issue triage --record` (ARTIFACT-TRIAGE-START-ORDER): post the verdict of a triage-mode judge work order as one comment on
 * its issue and add the label of the level when the issue has no priority label. A rerun posts no second comment.
 * `issue triage --confirm` posts the operator's start confirmation of one issue.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError, shellQuote } from "@dev-loops/core/cli/primitives";
import { labelToLevel, resolvePriorities } from "@dev-loops/core/config";
import { ASK_APPROVAL_KEY_RECOVERY, buildStartQuestion, OPERATOR_YES_OPTIONS, parseOperatorQuestion, readOperatorYes } from "@dev-loops/core/github/ask-merge-approval";
import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import { parseAnswerFile } from "@dev-loops/core/github/operator-decision-record";
import { buildStartConfirmationMarker, buildTriageMarker, findTriageVerdict, hasStartConfirmation, readTriageComments, startConfirmationRecovery, TRIAGE_DECISIONS } from "@dev-loops/core/loop/issue-triage";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { runChild } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mjs";
import { locateJudgeUnit, renderWorkOrder } from "../loop/emit-judge-work-order.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";
import { WorkOrderRefusal, materializationHash, verifyPulledResult, workOrderDigest } from "./_work-order-protocol.mjs";
import { commentIssue } from "./comment-issue.mjs";
import { editIssue } from "./edit-issue.mjs";
import { escapeProse } from "./post-gate-findings.mjs";

const USAGE = `Usage: triage-issue.mjs --record --plan <planPath> | --confirm --repo <owner/name> --issue <n> [--operator-answer-file <path>]
--record posts the verdict of a triage-mode judge work order (emit-judge-work-order.mjs --triage-issue) as one comment on the issue.
It needs the pull receipt of that work order, an unchanged title and body, and an issue without a verdict of a trusted author.
A rerun of a recorded order posts no second comment. When the issue has no priority label, the label of the level is added.
A failed label write keeps the verdict: the output holds label.ok false and label.recovery.
Output: { ok, repo, issue, decision, level, posted, commentUrl?, label: { ok, added?, skipped?, error?, recovery? } }
--confirm posts the operator's start confirmation as one comment, for the question \`Approve start of <owner/name> issue #<n>?\`.
Claude Code reads the signed record of the ask hook and ignores the answer file. Pi and Codex read the answer file
{ question, option, answer } whose question equals the filled question and whose option is Yes.
A rerun finds the comment and posts no second one.
Output: { ok, repo, issue, posted, commentUrl? }
A refusal writes nothing and prints { ok: false, refusal, error, recovery }, and for --confirm also { question, options }.
Exit codes: 0 recorded or confirmed, 1 refused or a failed GitHub read or write, 2 usage error, 3 refused comment-trust config load.`;

export class Refusal extends Error {
  constructor(refusal, message, recovery) { super(message); this.refusal = refusal; this.recovery = recovery; }
}

const LEVEL_RE = /^(P[0-3]|none)$/;

function checkVerdict(verdict, candidates = []) {
  const text = (value) => typeof value === "string" && value.trim() !== "";
  if (!TRIAGE_DECISIONS.includes(verdict?.decision)) return `needs a decision of ${TRIAGE_DECISIONS.join(", ")}`;
  if (typeof verdict.level !== "string" || !LEVEL_RE.test(verdict.level) || (verdict.decision === "accept" && verdict.level === "none")) return "needs a level P0, P1, P2 or P3 (or none on refuse and duplicate)";
  if (!text(verdict.reason)) return "needs a reason";
  if (!(Array.isArray(verdict.evidence) && verdict.evidence.length > 0 && verdict.evidence.every(text))) return "needs the evidence that it checked";
  const unanswered = candidates.filter(({ number }) => !(Array.isArray(verdict.candidates) && verdict.candidates.some((entry) => entry?.number === number && text(entry.answer))));
  return unanswered.length === 0 ? null : `needs an answer for the candidate(s) ${unanswered.map(({ number }) => `#${number}`).join(", ")}`;
}

// The judge writes this text after reading an untrusted issue: one line each, no live reference and no operator phrase.
const prose = (value) => escapeProse(neutralizeBareIssuePrIds(value.replace(/\s+/g, " ").trim()));

async function addLevelLabel({ repo, issue, level, labels, repoRoot, env, run, rerun }) {
  let label;
  try {
    const settings = readDevloopsSettings(repoRoot);
    if (settings.error) throw new Error(settings.error);
    const priorities = resolvePriorities(settings.priorities);
    if (labels.some((name) => labelToLevel(name, priorities))) return { ok: true, skipped: "has_priority_label" };
    label = priorities[level];
    if (!label) return { ok: true, skipped: "unmapped_level" };
    await editIssue({ repo, issue, addLabels: [label] }, { env, run });
    return { ok: true, added: label };
  } catch (error) {
    const create = error.message.includes(`'${label}' not found`) ? `create the label with \`node <dev-loops-package-root>/scripts/github/create-label.mjs --repo ${repo} --name ${shellQuote(label)}\`, then ` : "fix the error, then ";
    return { ok: false, error: error.message, recovery: renderCliText(error.recovery ?? `${create}re-run \`${rerun}\`: it posts no second comment and adds the label`, { env }) };
  }
}

/** The verdict comment of `issue`: the marker in the first line, then the escaped text of the judge. */
export function buildVerdictCommentBody({ issue, decision, level, execution, verdict }) {
  return [
    buildTriageMarker({ issue, decision, level, execution }),
    "## Triage verdict", "",
    `Decision: ${decision}`,
    `Level: ${level ?? "none"}`,
    `Reason: ${prose(verdict.reason)}`,
    "Evidence:",
    ...verdict.evidence.map((item) => `- ${prose(item)}`),
  ].join("\n");
}

/**
 * The verdict of a triage-mode judge plan. It counts only with the pull receipt of exactly that work order, from the
 * newest emission, with a valid shape and an answer for every pinned duplicate candidate.
 */
export async function readTriageDelivery({ plan, planPath, repoRoot, receiptTmpRoot, reemit, rerun }) {
  const order = plan.workOrder;
  const verdictPath = order.outputRefs[0];
  const redispatch = `re-dispatch the judge with the same work order (${plan.dispatchPrompt}), then ${rerun}`;
  const current = await locateJudgeUnit({ ref: plan.workOrderRef, tmpRoots: resolveLedgerCheckouts(repoRoot).map((root) => path.join(root, "tmp")) }).catch((error) => {
    if (error instanceof WorkOrderRefusal) error.recovery ??= `remove the corrupt or conflicting judge-emit-plan.json that the message names, then re-emit: ${reemit}`;
    throw error;
  });
  if (current?.newestPlanPath) throw new Refusal("plan_superseded", current.stale, `dispatch and record the newest emission: --plan ${shellQuote(current.newestPlanPath)}`);
  const delivery = await verifyPulledResult({ resultPath: verdictPath, receiptTmpRoot, role: "judge", workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity });
  if (!delivery.ok) throw new Refusal(delivery.reason, `judge delivery evidence failed (${delivery.reason}) for ${verdictPath}: a verdict counts only after a matching pull of ${plan.workOrderRef}`, delivery.recovery ?? redispatch);
  if (!current || current.stale || current.workOrderDigest !== plan.workOrderDigest || workOrderDigest(order) !== plan.workOrderDigest
    || materializationHash(renderWorkOrder(order, plan.executionIdentity)) !== delivery.receipt.materializationHash) {
    throw new Refusal("plan_integrity", `--plan ${planPath} does not reproduce the work order execution ${plan.executionIdentity} pulled`, reemit);
  }
  const verdict = await readFile(verdictPath, "utf8").then(JSON.parse).catch(() => null);
  const invalid = checkVerdict(verdict, order.candidates);
  if (invalid) throw new Refusal("invalid_verdict", `judge verdict ${verdictPath} ${invalid}`, `command rm -f ${shellQuote(verdictPath)}, then ${redispatch}`);
  return verdict;
}

export async function recordTriageVerdict({ planPath, cwd = process.cwd(), env = process.env, run = runChild, receiptTmpRoot }) {
  const repoRoot = resolveRepoRoot(cwd);
  receiptTmpRoot ??= resolveGateArtifactTmpRoot(repoRoot);
  const plan = await readFile(path.resolve(cwd, planPath), "utf8").then(JSON.parse).catch(() => null);
  const order = plan?.workOrder;
  const repo = order?.target?.repo;
  const issue = order?.target?.issue;
  const reemit = renderCliText(`node <dev-loops-package-root>/scripts/loop/emit-judge-work-order.mjs --repo ${repo ?? "<owner/name>"} --triage-issue ${issue || "<n>"}`, { env });
  if (order?.role !== "judge" || order.triageMode !== true || order.target.draft !== undefined || typeof order.outputRefs?.[0] !== "string" || typeof plan.executionIdentity !== "string") throw new Refusal("invalid_plan", `--plan ${planPath} is not a readable triage-mode judge emit plan of an issue (\`issue create\` reads the verdict of a draft)`, `pass the planPath that this command printed: ${reemit}`);
  const verdict = await readTriageDelivery({ plan, planPath, repoRoot, receiptTmpRoot, reemit, rerun: "re-run the record command with the same --plan" });

  const { issue: live } = await viewIssue({ repo, issue, fields: "title,body,labels" }, { env, run });
  const existing = findTriageVerdict(await readTriageComments({ repo, issue }, { env, run }), issue);
  const recorded = existing?.execution === plan.executionIdentity;
  if (existing && !recorded) throw new Refusal("verdict_exists", `issue #${issue} already has a triage verdict, and an issue gets one verdict`, `re-run \`loop startup --issue ${issue}\`: it reads the existing verdict`);
  const { decision } = recorded ? existing : verdict;
  const level = recorded ? existing.level : verdict.level === "none" ? null : verdict.level;
  let commentUrl;
  if (!recorded) {
    if (live.title !== order.issue.title || live.body !== order.issue.body) throw new Refusal("issue_text_changed", `the title or body of issue #${issue} changed since the judge read it`, reemit);
    const body = buildVerdictCommentBody({ issue, decision, level, execution: plan.executionIdentity, verdict });
    ({ commentUrl } = await commentIssue({ repo, issue, body }, { env, run }));
  }
  const rerun = `node <dev-loops-package-root>/cli/index.mjs issue triage --record --plan ${shellQuote(path.resolve(cwd, planPath))}`;
  const label = level ? await addLevelLabel({ repo, issue, level, labels: (live.labels ?? []).map((entry) => entry.name), repoRoot, env, run, rerun }) :{ ok: true, skipped: "no_level" };
  return { ok: true, repo, issue, decision, level, posted: !recorded, ...(commentUrl ? { commentUrl } : {}), label };
}

/**
 * `issue triage --confirm`: post the operator's start confirmation as one comment. Claude Code reads the signed record of
 * the ask hook, Pi and Codex the operator answer file. A rerun finds the comment and posts no second one.
 */
export async function confirmStart({ repo, issue, answerFile, cwd = process.cwd(), env = process.env, run = runChild }) {
  if (hasStartConfirmation(await readTriageComments({ repo, issue }, { env, run }), issue)) return { ok: true, repo, issue, posted: false };
  const command = renderCliText(`node <dev-loops-package-root>/cli/index.mjs issue triage --confirm --repo ${repo} --issue ${issue}`, { env });
  await requireOperatorYes({ question: buildStartQuestion({ repo, issue }), command, answerFile, cwd, env });
  const body = `${buildStartConfirmationMarker(issue)}\nOperator confirmation to start this issue.`;
  const { commentUrl } = await commentIssue({ repo, issue, body }, { env, run });
  return { ok: true, repo, issue, posted: true, commentUrl };
}

/**
 * Refuse unless the operator said `Yes` to `question`. Claude Code reads the signed record of the ask hook, Pi and
 * Codex the operator answer file. `command` is the rendered call that reads the yes; `extra` joins the refusal output.
 */
export async function requireOperatorYes({ question, command, answerFile, cwd = process.cwd(), env = process.env, extra = {} }) {
  const harness = resolveRuntimeHarness(env);
  const refuse = (refusal, message, recovery) => {
    throw Object.assign(new Refusal(refusal, message, recovery), { extra: { question, options: OPERATOR_YES_OPTIONS, ...extra } });
  };
  const recovery = startConfirmationRecovery({ harness, question, command });
  if (harness === "claude") {
    const { granted, keyProblem } = readOperatorYes(question, env);
    if (keyProblem) refuse("approval_key_unusable", `the signed record of \`${question}\` cannot be checked: ${keyProblem}`, `${ASK_APPROVAL_KEY_RECOVERY} For this question, do not ask the merge approval question. ${recovery}`);
    if (!granted) refuse("confirmation_missing", `no signed record of a \`Yes\` to \`${question}\` exists`, recovery);
  } else {
    let answer = null;
    let problem = "no --operator-answer-file was given";
    if (answerFile) {
      try {
        answer = parseAnswerFile(await readFile(path.resolve(cwd, answerFile), "utf8"));
        problem = "its question or option differs";
      } catch (error) {
        problem = error.message;
      }
    }
    if (answer?.question !== question || answer.option !== "Yes") refuse("confirmation_missing", `no answer file records a \`Yes\` to \`${question}\`: ${problem}`, recovery);
  }
}

const CLI_OPTIONS = {
  record: { type: "boolean" }, plan: { type: "string" },
  confirm: { type: "boolean" }, repo: { type: "string" }, issue: { type: "string" }, "operator-answer-file": { type: "string" },
  help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
};

// One mode per call, with its own flags only. The repo and number must form a start question the hook can read.
function usageProblem({ record, plan, confirm, repo, issue, "operator-answer-file": answerFile }) {
  if (record && confirm) return "triage takes --record or --confirm, not both";
  if (confirm) return plan === undefined && parseOperatorQuestion(buildStartQuestion({ repo, issue }))?.kind === "start" ? null : "triage --confirm needs --repo <owner/name> and --issue <n>, and takes no --plan";
  return record && plan && repo === undefined && issue === undefined && answerFile === undefined ? null : "triage needs --record and --plan <planPath>, and takes no --repo, --issue or --operator-answer-file";
}

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, run, receiptTmpRoot } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: CLI_OPTIONS }));
  } catch (error) {
    try {
      rethrowParseArgsError(error, { help: true });
    } catch (usageError) {
      process.stderr.write(`${formatCliError(usageError)}\n`);
      return 2;
    }
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n\n${JQ_OUTPUT_USAGE}\n`);
    return 0;
  }
  const problem = usageProblem(values);
  if (problem) {
    process.stderr.write(`${problem}\n${USAGE}\n`);
    return 2;
  }
  const jqSyntaxError = preflightJqFilter(values.jq);
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const emit = (payload) => emitResult(payload, { jq: values.jq, silent: values.silent, fields: values.fields });
  try {
    return emit(values.confirm
      ? await confirmStart({ repo: values.repo, issue: Number(values.issue), answerFile: values["operator-answer-file"], cwd, env, run })
      : await recordTriageVerdict({ planPath: values.plan, cwd, env, run, receiptTmpRoot }));
  } catch (error) {
    if (!(error instanceof Refusal) && !(error instanceof WorkOrderRefusal)) throw error;
    return emit({ ok: false, refusal: error.refusal, error: error.message, recovery: error.recovery, ...error.extra });
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseArgs({ args: process.argv.slice(2), options: CLI_OPTIONS }).values.help);
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}
