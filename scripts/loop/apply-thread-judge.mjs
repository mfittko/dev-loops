#!/usr/bin/env node
/**
 * Apply a thread-mode judge verdict (EXTERNAL-REVIEW-JUDGE-BEFORE-FIX): write the capture without the declined threads for the
 * fixer and print the replies the coordinator posts. Reads only the pinned plan and its reads, so a rerun gives the same result.
 */
import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { VALID_SEVERITIES, normalizeSeverity, validateJudgeVerdict } from "@dev-loops/core/loop/gate-fanin";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mjs";
import { WorkOrderRefusal, materializationHash, verifyPulledResult, workOrderDigest } from "../github/_work-order-protocol.mjs";
import { locateJudgeUnit, renderWorkOrder } from "./emit-judge-work-order.mjs";
import { normalizeOperatorFocus } from "./_operator-focus.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mjs";

const USAGE = `Usage: apply-thread-judge.mjs --plan <planPath> --head-sha <sha> --out <path> [--at-round-cap]
Applies the verdict of a thread-mode judge work order (emit-judge-work-order.mjs --threads-file). --head-sha is the current PR head.
--out receives the pinned capture without the declined threads (plus declinedThreadIds); pass it to emit-fixer-work-order.mjs --threads-file.
Prints { ok, out, threadCount, declined: [{ threadId, disposition: "deferred"|"rejected", body }] }; threadCount is the number of threads in --out.
A judge defer or reject of a high thread becomes act, and of a medium thread with --at-round-cap (pass it at the Copilot round cap). A judge defer of a nit thread is rejected.
An operator focus item pinned by the order whose fingerprint is a thread id and whose decision is act, defer or reject:<reason> replaces the judge disposition.
A refusal writes nothing and prints { ok: false, refusal, error, recovery }.
Exit codes: 0 applied, 1 refused, 2 usage/IO error.`;

class Refusal extends Error {
  constructor(refusal, message, recovery) { super(message); this.refusal = refusal; this.recovery = recovery; }
}

const readJsonFile = async (file) => JSON.parse(await readFile(file, "utf8"));

// Through a symlinked directory one file has two paths, so compare the real parent directory.
const realTarget = async (file) => path.join(await realpath(path.dirname(file)), path.basename(file));

// Longer than the minimum dismissal reason of reply-resolve-review-thread.mjs, so a short rationale never refuses the reply.
const DECLINE_PREFIX = "Declined after the thread judge pass: ";

function operatorDisposition(decision) {
  const text = decision.trim().toLowerCase();
  if (text === "act" || text === "defer") return text;
  return text.startsWith("reject:") ? "reject" : null;
}

// GATE-EXEC-ROUND-CAP-NO-DECLINE-RESOLVE and the severity floor: a coercion to act needs no operator stop (ADR 0188).
function judgeDisposition(entry, atRoundCap) {
  const severity = normalizeSeverity(entry.severity);
  if (severity === "high" || (atRoundCap && severity === "medium")) return "act";
  return severity === "nit" && entry.disposition === "defer" ? "reject" : entry.disposition;
}

export async function applyThreadJudge({ planPath, headSha, out, atRoundCap = false, cwd = process.cwd(), receiptTmpRoot }) {
  const repoRoot = resolveRepoRoot(cwd);
  receiptTmpRoot ??= resolveGateArtifactTmpRoot(repoRoot);
  const planFile = path.resolve(cwd, planPath);
  const plan = await readJsonFile(planFile).catch(() => null);
  const order = plan?.workOrder;
  const reemit = `dev-loops-run scripts/github/capture-review-threads.mjs --repo ${order?.target?.repo ?? "<owner/name>"} --pr ${order?.target?.pr ?? "<n>"} --unresolved --bodies --output <path>, then dev-loops-run scripts/loop/emit-judge-work-order.mjs --repo <owner/name> --pr <n> --head-sha <current head> --threads-file <path> --spec-file <spec> --identity-file <identity> (spec-context.mjs at the current head)`;
  const verdictPath = order?.outputRefs?.[0];
  if (order?.role !== "judge" || order.threadMode !== true || !Array.isArray(order.outputRefs) || order.outputRefs.length !== 1 || typeof verdictPath !== "string") throw new Refusal("invalid_plan", `--plan ${planPath} is not a readable thread-mode judge emit plan`, reemit);
  const redispatch = `re-dispatch the judge with the same work order (${plan.dispatchPrompt}), then re-run apply-thread-judge.mjs with the same --plan`;

  // A replaced plan refuses first: a re-dispatch of its work order can never become applicable.
  const current = await locateJudgeUnit({ ref: plan.workOrderRef, tmpRoots: resolveLedgerCheckouts(repoRoot).map((root) => path.join(root, "tmp")) });
  if (current?.newestPlanPath) throw new Refusal("plan_superseded", current.stale, `dispatch and apply the newest emission: --plan ${current.newestPlanPath}`);
  if (order.headSha !== headSha) throw new Refusal("head_moved", `--plan ${planPath} judged head ${order.headSha}, not --head-sha ${headSha}`, reemit);
  const delivery = await verifyPulledResult({ resultPath: verdictPath, receiptTmpRoot, role: "judge", workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity });
  if (!delivery.ok) throw new Refusal(delivery.reason, `judge delivery evidence failed (${delivery.reason}) for ${verdictPath}: a verdict counts only after a matching pull of ${plan.workOrderRef}`, delivery.recovery ?? redispatch);
  if (workOrderDigest(order) !== plan.workOrderDigest || materializationHash(renderWorkOrder(order, plan.executionIdentity)) !== delivery.receipt.materializationHash) {
    throw new Refusal("plan_integrity", `--plan ${planPath} does not reproduce the work order execution ${plan.executionIdentity} pulled`, reemit);
  }
  if (!current || current.stale || current.workOrderDigest !== plan.workOrderDigest) throw new Refusal("plan_stale", current?.stale ?? `no checkout holds the plan of ${plan.workOrderRef}`, reemit);

  let verdict;
  const invalid = (message) => new Refusal("invalid_verdict", `judge verdict ${verdictPath} ${message}`, redispatch);
  try { verdict = validateJudgeVerdict(await readJsonFile(verdictPath)); } catch (error) { throw invalid(`is refused: ${error.message}`); }
  if (verdict.headSha.trim().toLowerCase() !== headSha) throw invalid(`is for head ${verdict.headSha}, not ${headSha}`);
  const byIndex = new Map(verdict.dispositions.map((entry) => [entry.index, entry]));
  const missing = order.threads.filter((thread) => !byIndex.has(thread.index)).map((thread) => thread.index);
  if (missing.length > 0) throw invalid(`has no disposition for thread(s) ${missing.join(", ")}`);
  if (byIndex.size !== order.threads.length) throw invalid(`names an index outside the ${order.threads.length} pinned threads`);
  const unrated = verdict.dispositions.find((entry) => !VALID_SEVERITIES.has(normalizeSeverity(entry.severity)));
  if (unrated) throw invalid(`has no valid severity on index ${unrated.index}`);

  // The order pins both files by digest and the locate check above re-reads them, so these are the bytes the judge saw.
  const readPath = (kind) => order.requiredReads.find((read) => read.kind === kind)?.path;
  const capture = await readJsonFile(readPath("threads"));
  const focus = readPath("operator-focus") ? normalizeOperatorFocus(await readJsonFile(readPath("operator-focus"))) : null;
  const decisions = new Map((focus?.items ?? []).map((item) => [item.fingerprint, item.decision]));

  const declined = [];
  for (const { index, threadId } of order.threads) {
    const entry = byIndex.get(index);
    const decision = decisions.get(threadId);
    const operator = decision === undefined ? null : operatorDisposition(decision);
    const disposition = operator ?? judgeDisposition(entry, atRoundCap);
    if (disposition === "act") continue;
    const why = operator ? `Operator decision: ${decision}` : entry.rationale.trim();
    const followUp = disposition === "defer" ? `\n\nFollow-up: ${(entry.followUpDraft?.title ?? entry.title).trim()}` : "";
    // The reply writer refuses a bare issue or PR id.
    declined.push({ threadId, disposition: disposition === "defer" ? "deferred" : "rejected", body: neutralizeBareIssuePrIds(`${DECLINE_PREFIX}${why}${followUp}`) });
  }

  const declinedThreadIds = declined.map((item) => item.threadId);
  const threads = capture.threads.filter((thread) => !declinedThreadIds.includes(thread.threadId));
  const outPath = path.resolve(cwd, out);
  const sources = await Promise.all([planFile, verdictPath, ...order.requiredReads.map((read) => read.path)].map(realTarget));
  if (sources.includes(await realTarget(outPath))) throw new Refusal("out_overwrites_source", `--out ${out} is a source of this run`, "re-run with a --out path of its own");
  const tempPath = `${outPath}.tmp-${process.pid}`;
  await writeFile(tempPath, `${JSON.stringify({ ...capture, threads, declinedThreadIds }, null, 2)}\n`);
  await rename(tempPath, outPath);
  return { ok: true, out: outPath, threadCount: threads.length, declined };
}

const CLI_OPTIONS = { plan: { type: "string" }, "head-sha": { type: "string" }, out: { type: "string" }, "at-round-cap": { type: "boolean" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS };

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), receiptTmpRoot } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: CLI_OPTIONS }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n\n${JQ_OUTPUT_USAGE}\n`);
    return 0;
  }
  const required = ["plan", "head-sha", "out"].filter((key) => !values[key]);
  if (required.length > 0) {
    process.stderr.write(`missing --${required.join(", --")}\n${USAGE}\n`);
    return 2;
  }
  const jqSyntaxError = preflightJqFilter(values.jq);
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const emit = (payload) => emitResult(payload, { jq: values.jq, silent: values.silent, fields: values.fields });
  try {
    return emit(await applyThreadJudge({ planPath: values.plan, headSha: values["head-sha"].toLowerCase(), out: values.out, atRoundCap: values["at-round-cap"] === true, cwd, receiptTmpRoot }));
  } catch (error) {
    if (!(error instanceof Refusal) && !(error instanceof WorkOrderRefusal)) throw error;
    const recovery = error.recovery ?? "re-run capture-review-threads.mjs, then emit-judge-work-order.mjs --threads-file at the current head, and apply the new plan";
    return emit({ ok: false, refusal: error.refusal, error: error.message, recovery });
  }
}

if (isDirectCliRun(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
