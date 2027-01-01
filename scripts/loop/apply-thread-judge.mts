#!/usr/bin/env node
/**
 * Apply a thread-mode judge verdict (EXTERNAL-REVIEW-JUDGE-BEFORE-FIX): write the capture without the declined threads for the
 * fixer and print the replies the coordinator posts. Reads only the pinned plan and its reads, so a rerun gives the same result.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError, shellQuote } from "@dev-loops/core/cli/primitives";
import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { VALID_SEVERITIES, normalizeSeverity, validateJudgeVerdict } from "@dev-loops/core/loop/gate-fanin";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { escapeProse } from "../github/_gate-finding-text.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { WorkOrderRefusal, materializationHash, verifyPulledResult, workOrderDigest, type LocatedUnit, type ReceiptCheck, type StaleUnit } from "../github/_work-order-protocol.mts";
import { locateJudgeUnit, renderWorkOrder } from "./emit-judge-work-order.mts";
import { deferredFingerprints, normalizeOperatorFocus, rejectedFingerprints } from "./_operator-focus.mts";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mts";

const USAGE = `Usage: apply-thread-judge.mjs --plan <planPath> --head-sha <sha> --out <path> [--at-round-cap]
Applies the verdict of a thread-mode judge work order (emit-judge-work-order.mjs --threads-file). --head-sha is the current PR head.
--out takes a path of its own, never a source of this run, and receives the pinned capture without the declined threads (plus declinedThreadIds); pass it to emit-fixer-work-order.mjs --threads-file.
Prints { ok, out, threadCount, declined: [{ threadId, disposition: "deferred"|"rejected", body }] }; threadCount is the number of threads in --out.
A judge defer or reject of a high thread becomes act, and of a medium thread with --at-round-cap (pass it at the Copilot round cap). A judge defer of a nit thread is rejected.
An operator focus item pinned by the order whose fingerprint is a thread id and whose decision is act, defer or reject:<reason> replaces the judge disposition.
A refusal writes nothing and prints { ok: false, refusal, error, recovery }.
Exit codes: 0 applied, 1 refused, 2 usage/IO error.`;

const refuse = (refusal: string, message: string, recovery: string) => new WorkOrderRefusal(refusal, message, false, recovery);

const readJsonFile = async (file: string) => JSON.parse(await readFile(file, "utf8"));

// Longer than the minimum dismissal reason of reply-resolve-review-thread.mjs, so a short rationale never refuses the reply.
const DECLINE_PREFIX = "Declined after the thread judge pass: ";

// GATE-EXEC-ROUND-CAP-NO-DECLINE-RESOLVE and the severity floor: a coercion to act needs no operator stop (ADR 0188).
function judgeDisposition(entry: { severity?: unknown; disposition: string }, atRoundCap: boolean) {
  const severity = normalizeSeverity(entry.severity);
  if (severity === "high" || (atRoundCap && severity === "medium")) return "act";
  return severity === "nit" && entry.disposition === "defer" ? "reject" : entry.disposition;
}

export async function applyThreadJudge({ planPath, headSha, out, atRoundCap = false, cwd = process.cwd(), receiptTmpRoot }: { planPath: string; headSha: string; out: string; atRoundCap?: boolean; cwd?: string; receiptTmpRoot?: string }) {
  const repoRoot = resolveRepoRoot(cwd);
  receiptTmpRoot ??= resolveGateArtifactTmpRoot(repoRoot);
  const planFile = path.resolve(cwd, planPath);
  const plan = await readJsonFile(planFile).catch(() => null);
  const order = plan?.workOrder;
  const reemit = `dev-loops-run scripts/github/capture-review-threads.mjs --repo ${order?.target?.repo ?? "<owner/name>"} --pr ${order?.target?.pr ?? "<n>"} --unresolved --bodies --output <path>, then dev-loops-run scripts/loop/emit-judge-work-order.mjs --repo <owner/name> --pr <n> --head-sha <current head> --threads-file <path> --spec-file <spec> --identity-file <identity> (spec-context.mjs at the current head)`;
  const verdictPath = order?.outputRefs?.[0];
  if (order?.role !== "judge" || order.threadMode !== true || !Array.isArray(order.outputRefs) || order.outputRefs.length !== 1 || typeof verdictPath !== "string") throw refuse("invalid_plan", `--plan ${planPath} is not a readable thread-mode judge emit plan`, reemit);
  const redispatch = `re-dispatch the judge with the same work order (${plan.dispatchPrompt}), then re-run apply-thread-judge.mjs with the same --plan`;

  // A replaced plan refuses first: a re-dispatch of its work order can never become applicable.
  // cast: the judge adapter gives a unit, a stale marker with the newest plan path, or none.
  const current = await locateJudgeUnit({ ref: plan.workOrderRef, tmpRoots: resolveLedgerCheckouts(repoRoot).map((root) => path.join(root, "tmp")) }) as (Partial<LocatedUnit> & Partial<StaleUnit>) | null | undefined;
  // cast (`stale!`): a unit with a newest plan path is stale.
  if (current?.newestPlanPath) throw refuse("plan_superseded", current.stale!, `dispatch and apply the newest emission: --plan ${current.newestPlanPath}`);
  if (order.headSha !== headSha) throw refuse("head_moved", `--plan ${planPath} judged head ${order.headSha}, not --head-sha ${headSha}`, reemit);
  const delivery = await verifyPulledResult({ resultPath: verdictPath, receiptTmpRoot, role: "judge", workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity });
  // casts: a failed check holds a reason, and only the receipt check adds a recovery.
  if (!delivery.ok) throw refuse(delivery.reason!, `judge delivery evidence failed (${delivery.reason}) for ${verdictPath}: a verdict counts only after a matching pull of ${plan.workOrderRef}`, (delivery as ReceiptCheck).recovery ?? redispatch);
  // cast (`delivery.receipt!`): a passed check holds its receipt.
  if (workOrderDigest(order) !== plan.workOrderDigest || materializationHash(renderWorkOrder(order, plan.executionIdentity)) !== (delivery as ReceiptCheck).receipt!.materializationHash) {
    throw refuse("plan_integrity", `--plan ${planPath} does not reproduce the work order execution ${plan.executionIdentity} pulled`, reemit);
  }
  if (!current || current.stale || current.workOrderDigest !== plan.workOrderDigest) throw refuse("plan_stale", current?.stale ?? `no checkout holds the plan of ${plan.workOrderRef}`, reemit);

  let verdict;
  // The refused file still postdates the first pull receipt, so a join would accept it before the new run writes.
  const invalid = (message: string) => refuse("invalid_verdict", `judge verdict ${verdictPath} ${message}`, `command rm -f ${shellQuote(verdictPath)}, then ${redispatch}`);
  try { verdict = validateJudgeVerdict(await readJsonFile(verdictPath)); } catch (error: any) { throw invalid(`is refused: ${error.message}`); }
  if (verdict.headSha.trim().toLowerCase() !== headSha) throw invalid(`is for head ${verdict.headSha}, not ${headSha}`);
  const byIndex = new Map(verdict.dispositions.map((entry) => [entry.index, entry]));
  const threadsOfOrder: { index: number; threadId: string }[] = order.threads;
  const missing = threadsOfOrder.filter((thread) => !byIndex.has(thread.index)).map((thread) => thread.index);
  if (missing.length > 0) throw invalid(`has no disposition for thread(s) ${missing.join(", ")}`);
  if (byIndex.size !== order.threads.length) throw invalid(`names an index outside the ${order.threads.length} pinned threads`);
  const unrated = verdict.dispositions.find((entry) => !VALID_SEVERITIES.has(normalizeSeverity(entry.severity) as string)); // cast: a value outside the set is refused.
  if (unrated) throw invalid(`has no valid severity on index ${unrated.index}`);

  // The order pins both files by digest and the locate check above re-reads them, so these are the bytes the judge saw.
  const readPath = (kind: string) => order.requiredReads.find((read: { kind: string }) => read.kind === kind)?.path;
  const capture = await readJsonFile(readPath("threads"));
  const focus = readPath("operator-focus") ? normalizeOperatorFocus(await readJsonFile(readPath("operator-focus"))) : null;
  const decisions = new Map((focus?.items ?? []).map((item) => [item.fingerprint, item.decision]));
  const rejected = rejectedFingerprints(focus);
  const deferred = deferredFingerprints(focus);

  const declined = [];
  for (const { index, threadId } of threadsOfOrder) {
    // cast: the missing-thread check above refuses an index without a disposition.
    const entry = byIndex.get(index)!;
    const decision = decisions.get(threadId);
    const operator = decision?.trim().toLowerCase() === "act" ? "act" : rejected.has(threadId) ? "reject" : deferred.has(threadId) ? "defer" : null;
    const disposition = operator ?? judgeDisposition(entry, atRoundCap);
    if (disposition === "act") continue;
    // The judge writes this text after reading external threads; the reply writer also refuses a bare issue or PR id and an operator-owned phrase (ADR 0258).
    const prose = (text: string) => escapeProse(neutralizeBareIssuePrIds(text));
    const why = prose(operator ? `Operator decision: ${decision}` : entry.rationale);
    // cast (`followUpDraft!`): the verdict check requires a draft for a defer.
    const followUp = disposition === "defer" ? `\n\nFollow-up: ${prose(entry.disposition === "defer" ? entry.followUpDraft!.title : entry.title)}` : "";
    declined.push({ threadId, disposition: disposition === "defer" ? "deferred" : "rejected", body: `${DECLINE_PREFIX}${why}${followUp}` });
  }

  const declinedThreadIds = declined.map((item) => item.threadId);
  const threads = capture.threads.filter((thread: { threadId: string }) => !declinedThreadIds.includes(thread.threadId));
  const outPath = path.resolve(cwd, out);
  const tempPath = `${outPath}.tmp-${process.pid}`;
  await writeFile(tempPath, `${JSON.stringify({ ...capture, threads, declinedThreadIds }, null, 2)}\n`);
  await rename(tempPath, outPath);
  return { ok: true, out: outPath, threadCount: threads.length, declined };
}

const CLI_OPTIONS = { plan: { type: "string" }, "head-sha": { type: "string" }, out: { type: "string" }, "at-round-cap": { type: "boolean" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS } as const;

interface Options extends OutputOptions {
  planPath: string;
  headSha: string;
  out: string;
  atRoundCap: boolean;
}

function parseCliArgs(argv: string[]): Options {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: CLI_OPTIONS }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  // cast: a help call reads no other field.
  if (values.help) return { help: true } as Options;
  const required = (["plan", "head-sha", "out"] as const).filter((key) => !values[key]);
  if (required.length > 0) throw Object.assign(new Error(`missing --${required.join(", --")}\n${USAGE}`), { plain: true });
  // casts: the required check above refuses a missing value.
  return { planPath: values.plan!, headSha: values["head-sha"]!.toLowerCase(), out: values.out!, atRoundCap: values["at-round-cap"] === true, jq: values.jq, silent: values.silent, fields: values.fields };
}

type Result = Awaited<ReturnType<typeof applyThreadJudge>> | { ok: false, refusal: string, error: string, recovery: string };

async function applyOrRefuse({ planPath, headSha, out, atRoundCap }: Options, { cwd, receiptTmpRoot }: CommandContext & { receiptTmpRoot?: string }): Promise<Result> {
  try {
    return await applyThreadJudge({ planPath, headSha, out, atRoundCap, cwd, receiptTmpRoot });
  } catch (error) {
    if (!(error instanceof WorkOrderRefusal)) throw error;
    const recovery = error.recovery ?? "re-run capture-review-threads.mjs, then emit-judge-work-order.mjs --threads-file at the current head, and apply the new plan";
    return { ok: false, refusal: error.refusal, error: error.message, recovery };
  }
}

const SHELL: CommandShell<Options, Result, { receiptTmpRoot?: string }> = {
  usage: `${USAGE}\n\n${JQ_OUTPUT_USAGE}\n`,
  parse: parseCliArgs,
  operate: applyOrRefuse,
  argumentExit: 2,
  // A missing option prints as plain text with the usage.
  formatArgumentError: (error: any) => (error.plain ? error.message : formatCliError(error)),
  formatError: formatCliError,
  errorExit: () => 2,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & { receiptTmpRoot?: string }) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
