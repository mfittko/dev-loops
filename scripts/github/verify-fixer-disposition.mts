#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { FULL_HEAD_SHA_ERROR, normalizeFullHeadSha } from "../lib/head-sha.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { loadKnownRuleIds } from "../lib/known-rule-ids.mts";
import { buildLogPath } from "./write-gate-findings-log.mts";
import { listRestPrReviews } from "@dev-loops/core/github/pr-reads";
import { isTrustedDispositionAuthor, readReviewBodyMarkers, readReviewMarkerCommits } from "./_copilot-body-disposition.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { assertTmpRootOutsideLinkedWorktree, gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { captureParsedReviewThreads, replyAndMaybeResolve } from "./_review-thread-mutations.mts";
import { resolveThread } from "@dev-loops/core/github/pr-writes";
import { postIssueComment } from "@dev-loops/core/github/issue-ops";
import { readReviewComment, viewPr } from "@dev-loops/core/github/pr-reads";
import { planBatchReplyTargets } from "./reply-resolve-review-threads.mts";
import { buildContainmentMap, isCommitContainedByHead } from "./_commit-containment.mts";
import { DELIVERY_WAIT_SECONDS, fixerReportPath, verifyPulledResult, workOrderDigest } from "./_work-order-protocol.mts";
import {
  evaluateFixerDisposition,
  composeFixerReplyBody,
  FIXER_COMMIT_CLAIM_KINDS,
  FIXER_DISPOSITION_FAILED_STEP,
  FIXER_DISPOSITION_KIND,
  isDeltaBodyItem,
  isLowOnlyActItem,
  normalizeFixerDispositionHandoff,
  siteCoverageGaps,
} from "@dev-loops/core/loop/fixer-disposition";
import { sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";
import { LOOP_DERIVED_CI_CHECK_NAMES } from "@dev-loops/core/loop/copilot-ci-status";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { fixerEmitCarryAccepts } from "./_carried-verdict.mts";
import { authenticateOriginalPlan } from "./_fixer-emission-evidence.mts";
import { repoSlugFor } from "./_gate-artifact-paths.mts";
import { isFullyJudged } from "@dev-loops/core/loop/gate-fanin";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { ledgerTmpRoot, readReleasedBodyDigest, readReviewedBodySha256 } from "./_gate-context-reader.mts";
import { refuseOpenHumanDecision } from "./write-gate-findings-log.mts";
import { operatorFocusDigestEntry } from "../loop/_operator-focus.mts";
import { scriptCommand } from "../lib/timeout-flag.mts";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { observeHeadCiSignals } from "./observe-head-ci.mts";
import { normalizeHeadScopedCiContract } from "@dev-loops/core/loop/copilot-ci-status";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";

// A work-order read binds its bytes by a bare or `sha256:`-prefixed hex digest; compare the bare hex.
const bytesMatchReadSha256 = (bytes: Buffer, sha256: unknown) => createHash("sha256").update(bytes).digest("hex") === String(sha256 ?? "").replace(/^sha256:/, "");

const USAGE = `Usage: verify-fixer-disposition.mjs --repo <owner/name> --pr <number> --head-sha <sha> --fixer-plan <path> [--tmp-root <path>]
Enforce GATE-EXEC-FIXER-DISPOSITION-BOUNDARY: verify every review thread a fixer
claims to have tackled since its last push is fully disposed (commit contained
by the observed PR head, replied with that commit's evidence, resolved, and
re-verified live) before the loop may request/dispatch/post another review or
gate round.
For an act-list work order the verifier checks the site coverage records a handoff carries;
an act item without a record is not refused.
A work order with source: "threads" needs no disposition entry for a pinned thread.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
  --head-sha <sha>      FULL observed PR head commit SHA (40 or 64 hex chars); must
                        equal the live PR headRefOid
  --fixer-plan <path>   The fixer-emit-plan.json the full-phase fixer was dispatched
                        from (emit-fixer-work-order.mjs, ADR 0106). The disposition
                        handoff { headSha, dispositions } is read from the plan's
                        outputRef. Each dispositions entry is { threadId | reviewId,
                        fixingCommitSha, disposition: "tackled"|"partially_fixed"|"deferred"|"rejected",
                        fingerprint?, replyNote?, validation? }; each entry carries exactly one
                        of threadId or reviewId, plus fixingCommitSha and
                        disposition. A tackled or partially_fixed threadId entry
                        needs fixingCommitSha as the full 40-character SHA, and a
                        partially_fixed entry needs a replyNote; a reviewId entry
                        needs the full 40-character SHA for every disposition.
                        partially_fixed and replyNote apply to threadId entries
                        only (a reviewId entry refuses both).
                        A review-body work order (emit-fixer-work-order.mjs
                        --review-id) takes a { reviewId, fixingCommitSha,
                        disposition } entry written by the fixer; the verifier
                        re-reads the review live (a changed body or a vanished
                        review refuses), checks commit_not_contained, then
                        fix_not_after_review (the cited commit is already
                        contained by the reviewed commit; commit the fix after
                        it, push, rewrite the handoff, re-run), then posts one
                        dev-loops:review-body-disposition marker comment citing the
                        fixing commit unless a marker for it is already live. An
                        untrusted marker the verifier's own identity posted fails
                        marker_author_untrusted and is never posted again (a
                        foreign untrusted marker does not block the post); a
                        --check run reports that state as reply_missing.
                        The handoff counts only with a matching fixer pull receipt,
                        when written at or after that pull. Its candidate head X
                        may precede live --head-sha H only after containment and
                        per-commit historical thread-site checks; a proven
                        base-only merge passes; other uncertainty names
                        pre_approval_gate (ready PR) or the next draft_gate round
                        (draft PR) with --known-findings.
CI guard: a plan that has a source refuses when the head's checks are not settled green:
  ci_failed (red), ci_pending (pending), ci_unknown (unreadable or unsupported).
  The guard judges only check runs listed in the PR statusCheckRollup, the set
  wait-pr-checks uses. A pushed head with no checks is judged against the order
  head: ci_pending when the order head ran CI, otherwise it passes, unless
  .devloops sets ci.headsNeverCheckless: true, which refuses ci_pending; when the
  order head's checks are unreadable the guard refuses ci_unknown. A ci_pending
  refusal publishes no report. Resolve no thread and hand back the code; on a
  first ci_pending refusal follow its recovery once.
Optional:
  --check                      Read-only delivery and live-state check; never
                               write a checkpoint or reply/resolve a thread.
  --report-path <path>         Absolute path of the join report. Valid only with --check
                               (refused otherwise, and when it equals the
                               plan's outputRef). The verifier publishes its final result
                               there once per successful run, last and atomically (temp file, then hard link; an existing report is never
                               replaced and a later run with the same path refuses): the result with outcome
                               "complete" or "incomplete", or on a refusal other than ci_pending
                               { ok: false, outcome: "refused", error, recovery? }. A full-phase order
                               derives it as <outputRef>.report (joinRef).
  --tmp-root <path>            Root tmp directory for the checkpoint and the pull
                               receipts (default: the main git worktree's tmp/, so
                               a prune of a linked worktree never takes the
                               checkpoint with it). A path inside a linked
                               worktree is refused (exit 1).
Idempotent: re-entry re-verifies the receipt against the plan, rewrites the
checkpoint for --head-sha and re-verifies live GitHub state; a thread already
replied with its commit's evidence is never replied to twice. On a resolved
thread without its evidenced reply (including a thread whose replies cite only a
short SHA, and a noted entry without its composed reply), the verifier posts the
composed reply (step replied) and skips the resolve call.
In --check mode checkpointPath is null and all evidence remains unchanged.
Output for normal verification or --check (stdout, JSON):
  { "ok": true, "repo": "owner/name", "pr": 17, "headSha": "...", "checkpointPath": "...",
    "complete": true|false, "incomplete": [{ threadId | reviewId, expectedCommit, failedStep, error? }],
    "forbiddenActions": [...], "nextAction": "..."|null, "reason": "..."|null,
    "actions": [{ threadId | reviewId, ok, step? , error? }] }
  A review-body run reports reviewId entries; its action step is marker_comment_posted.
Error output (stderr, JSON):
  { "ok": false, "error": "...", "recovery"?: "...", "hint"?: "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh/runtime failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

// Plans, handoffs and GitHub answers are parsed JSON; each field is checked where it is read.
type Json = any;
type Runtime = { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof defaultRunChild; repoRoot?: string; onUnread?: () => void };
// A missing file is an answer; any other read or parse failure means the file was not read.
const unreadUnlessMissing = (error: unknown, onUnread?: () => void) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") onUnread?.(); };
type VerifyOptions = { help?: boolean; check?: boolean; repo: string; pr: number; headSha: string; fixerPlan: string; tmpRoot?: string; reportPath?: string; jq?: string; silent?: boolean; fields?: string };
type Action = { threadId?: string; reviewId?: string; ok: boolean; step?: string; error?: string };
type MarkerFailure = { reviewId?: string; expectedCommit: string | null; failedStep: string; error: string };

export function parseVerifyFixerDispositionCliArgs(argv: string[]): VerifyOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      check: { type: "boolean" },
      repo: { type: "string" },
      pr: { type: "string" },
      "head-sha": { type: "string" },
      "fixer-plan": { type: "string" },
      "tmp-root": { type: "string" },
      "report-path": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: Partial<VerifyOptions> = {
    help: false,
    check: false,
    repo: undefined,
    pr: undefined,
    headSha: undefined,
    fixerPlan: undefined,
    tmpRoot: undefined,
    reportPath: undefined,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options as VerifyOptions; // cast: a caller checks `help` before it reads another key.
    }
    if (token.name === "check") {
      options.check = true;
      continue;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "head-sha") {
      const sha = normalizeFullHeadSha(requireTokenValue(token, parseError));
      if (!sha) throw parseError(FULL_HEAD_SHA_ERROR);
      options.headSha = sha;
      continue;
    }
    if (token.name === "fixer-plan") {
      const fixerPlan = requireTokenValue(token, parseError).trim();
      if (fixerPlan.length === 0) {
        throw parseError("--fixer-plan requires a non-empty path");
      }
      options.fixerPlan = fixerPlan;
      continue;
    }
    if (token.name === "tmp-root") {
      options.tmpRoot = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "report-path") {
      options.reportPath = requireTokenValue(token, parseError).trim();
      if (!path.isAbsolute(options.reportPath)) throw parseError("--report-path must be an absolute path; pass <outputRef>.report from the emitted fixer plan (joinRef)");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const missing = (["repo", "pr", "headSha", "fixerPlan"] as const).filter((k) => options[k] === undefined);
  if (options.reportPath !== undefined && !options.check) throw parseError(REPORT_PATH_NEEDS_CHECK_ERROR);
  if (missing.length > 0) {
    throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  }
  try {
    parseRepoSlug(options.repo!); // cast: the `missing` check above refused a missing repo.
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options as VerifyOptions; // cast: the `missing` check above refused each missing required key.
}

// ADR 0106 delivery evidence: the handoff counts only for the intended full-phase
// fixer invocation, with a matching pull receipt, written at or after that pull,
// and naming the observed head. Throws a clear error otherwise; nothing is written.
async function loadDeliveredHandoff(options: Pick<VerifyOptions, "repo" | "pr" | "headSha" | "fixerPlan">, { repoRoot, receiptTmpRoot, runtime }: { repoRoot: string; receiptTmpRoot: string; runtime: Runtime }) {
  const planPath = path.resolve(repoRoot, options.fixerPlan);
  let plan: Json;
  let planBytes: Buffer;
  try {
    planBytes = await readFile(planPath);
    plan = JSON.parse(planBytes as unknown as string); // cast: JSON.parse converts the Buffer to its string.
  } catch (error) {
    unreadUnlessMissing(error, runtime.onUnread);
    throw new Error(`Cannot read --fixer-plan "${options.fixerPlan}": ${error instanceof Error ? error.message : String(error)}`);
  }
  // Bind the plan to its digest before trusting any field of it.
  if (!plan?.workOrder || workOrderDigest(plan.workOrder) !== plan.workOrderDigest) {
    throw new Error(`--fixer-plan "${options.fixerPlan}" does not match its workOrderDigest; the plan was edited after emission, re-emit it`);
  }
  const order = plan.workOrder;
  if (order?.role !== "fixer" || order.phase !== "full" || order.target?.repo !== options.repo || order.target?.pr !== options.pr) {
    throw new Error(`--fixer-plan "${options.fixerPlan}" is not a full-phase fixer work order for ${options.repo}#${options.pr}`);
  }
  const complete = order.operation === "complete";
  if (complete) {
    const reads: Json[] = Array.isArray(order.requiredReads) ? order.requiredReads : [];
    const ofKind = (kind: string) => reads.filter((read) => read?.kind === kind);
    const required = (kind: string) => ofKind(kind).length === 1 && ofKind(kind)[0].required === true;
    const digest = (key: string) => /^[a-f0-9]{64}$/.test(order.authority?.[key] ?? "");
    if (!Array.isArray(order.mutationAuthority?.allowedPaths) || order.mutationAuthority.allowedPaths.length
      || typeof order.mutationAuthority.branch !== "string" || !order.mutationAuthority.branch.trim()
      || !Array.isArray(order.outputRefs) || order.outputRefs.length !== 1
      || typeof order.executionRules?.contract !== "string") throw new Error("complete requires empty source selectors, branch, single output and execution rules");
    if (!["act-list", "threads"].includes(order.source) || !required(order.source)
      || ofKind(order.source === "act-list" ? "threads" : "act-list").length || !digest("sourceDigest")) throw new Error("complete requires exactly one authenticated ACT or THREAD source");
  }
  // outputRefs is local material outside the digest, so an edited plan field is never trusted: the
  // handoff path is derived from the plan location and execution, exactly as the emitter builds it.
  const handoffPath = path.join(path.dirname(planPath), plan.executionIdentity, "fixer-disposition.json");
  const receipt = await verifyPulledResult({
    resultPath: handoffPath, receiptTmpRoot, role: "fixer", workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity, onUnread: runtime.onUnread,
  });
  // A result_* failure still carries the verified receipt; it throws below, after the plan binding checks.
  if (!receipt.ok && !receipt.receipt) throw new Error(`fixer pull receipt for ${plan.workOrderRef} failed verification: ${receipt.reason}; dispatch a fresh fixer execution`);
  // The plan location is caller-supplied: bind it to the plan the pull read, so a copied plan never names its own handoff.
  const receiptPlanPath = receipt.receipt?.subject?.planPath;
  const real = (p: string) => realpath(p).catch(() => path.resolve(p));
  if (typeof receiptPlanPath !== "string" || await real(planPath) !== await real(receiptPlanPath)) {
    throw new Error(`--fixer-plan "${options.fixerPlan}" is not the plan the fixer pull read (${receiptPlanPath}); pass the emitted plan`);
  }
  const outputRef = String(order.outputRefs?.[0] ?? "");
  const sameDir = async (a: string, b: string) => (await realpath(a).catch(() => a)) === (await realpath(b).catch(() => b));
  if (path.relative(path.dirname(path.dirname(outputRef)), outputRef) !== path.relative(path.dirname(planPath), handoffPath)
    || !(await sameDir(path.dirname(path.dirname(outputRef)), path.dirname(planPath)))) {
    throw new Error(`--fixer-plan "${options.fixerPlan}" outputRef ${order.outputRefs?.[0]} is not the emitted handoff path ${handoffPath}; the plan was edited after emission, re-emit it`);
  }
  // Optional subject evidence never strengthens ordinary legacy delivery admission.
  const bindActiveFixer = async (outputMissing: boolean) => {
    try {
      const canonical = path.join(await realpath(receiptTmpRoot), "gate-fixer", repoSlugFor(options.repo), `pr-${options.pr}`, "fixer-emit-plan.json");
      if (await realpath(planPath) !== canonical) return;
      const subject = receipt.receipt.subject;
      if (normalizeFullHeadSha(order.headSha) !== order.headSha || typeof order.mutationAuthority?.branch !== "string" || !order.mutationAuthority.branch.trim()) return;
      if (subject.repo !== options.repo || subject.pr !== options.pr || subject.headSha !== order.headSha
        || subject.branch !== order.mutationAuthority?.branch || subject.phase !== "full"
        || receipt.receipt.materializationHash !== plan.materializationHash) return;
      await authenticateOriginalPlan({ plan, canonical, receiptTmpRoot: await realpath(receiptTmpRoot), requireReceipt: true });
      const executionDir = path.join(path.dirname(canonical), plan.executionIdentity);
      const directory = await lstat(executionDir).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
      if (directory ? !directory.isDirectory() || await realpath(executionDir) !== executionDir : !outputMissing) return;
      const info = await lstat(handoffPath).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
      if (outputMissing ? info !== null : !info?.isFile() || info.isSymbolicLink()) return;
      if (!(await readFile(planPath)).equals(planBytes)) return;
      return { workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity,
        planPath, subject: receipt.receipt.subject, outputMissing };
    } catch { return; }
  };
  if (receipt.reason === "result_missing") {
    const error = new Error(`result_missing: no fixer disposition handoff at the work order's outputRef ${handoffPath}; a receipt alone is never completion`);
    const activeFixer = await bindActiveFixer(true);
    if (activeFixer) Object.assign(error, { code: "FIXER_RESULT_MISSING", activeFixer });
    throw error;
  }
  // verifyPulledResult compares the handoff mtime to the receipt file mtime: one filesystem clock.
  if (receipt.reason === "result_predates_pull") {
    throw new Error(`result_predates_pull: the disposition handoff ${handoffPath} was written before the pull at ${receipt.receipt.pulledAt}; a stale or replayed disposition never advances`);
  }
  const observedHead = options.headSha;
  let raw;
  try {
    raw = JSON.parse(await readFile(handoffPath, "utf8"));
  } catch (error) {
    unreadUnlessMissing(error, runtime.onUnread);
    throw new Error(`Fixer disposition handoff ${handoffPath} is not valid JSON`);
  }
  if (raw?.headSha !== observedHead && (!order.source || !normalizeFullHeadSha(raw?.headSha))) {
    throw new Error(`Fixer disposition handoff claims head ${raw?.headSha}, not the observed head ${options.headSha}; refresh the PR state before verifying`);
  }
  // Keep every existing report authority at X; only live observation and delivery run at H.
  options = { ...options, headSha: raw.headSha };
  if (order.headSha !== options.headSha) {
    let contained: { contained: boolean; reason?: unknown } = await isCommitContainedByHead({ repo: options.repo, commitSha: order.headSha, headSha: options.headSha }, runtime);
    // A descendant re-entry (issue 2787 C14) emits a complete order at the live head L, ahead of the candidate C: the order head L must stay contained by the observed live head, so a PR reset to C refuses.
    if (!contained.contained && complete) contained = observedHead === order.headSha ? { contained: true } : await isCommitContainedByHead({ repo: options.repo, commitSha: order.headSha, headSha: observedHead }, runtime);
    if (!contained.contained) throw new Error(`the work order head ${order.headSha} is not contained by the observed head ${options.headSha}: ${contained.reason}`);
  }
  const threadsRead = (order.requiredReads ?? []).find((read: Json) => read?.kind === "threads");
  let source: Json;
  if (threadsRead) {
    const bytes = await readFile(threadsRead.path);
    if (!bytesMatchReadSha256(bytes, threadsRead.sha256)) {
      throw new Error(`the work order's threads ${threadsRead.path} differ from the sha256 the work order binds`);
    }
    source = JSON.parse(bytes.toString("utf8"));
    if (sha256Hex(source).slice(7) !== order.authority?.sourceDigest) {
      throw new Error(`the work order's threads ${threadsRead.path} differ from the canonical authority.sourceDigest the work order binds`);
    }
    if (!Array.isArray(source?.threads) || source.threads.some((thread: Json) => typeof thread?.threadId !== "string" || !thread.threadId)) {
      throw new Error(`the work order's threads ${threadsRead.path} have invalid thread IDs`);
    }
  }
  const handoff = normalizeFixerDispositionHandoff(raw, { ruleIds: loadKnownRuleIds() });
  if (threadsRead) {
    const disposed = new Set(handoff.dispositions.map((entry) => entry.threadId));
    const missing = source.threads.filter((thread: Json) => !disposed.has(thread.threadId));
    // A gate-fix `threads` order writes no dispositions; the coordinator replies to its threads.
    if (order.source !== "threads" && missing.length) throw new Error(`the handoff has no disposition entry for source thread(s) ${missing.map((thread: Json) => thread.threadId).join(", ")}`);
    if (complete) {
      const pinned = new Set(source.threads.map((thread: Json) => thread.threadId));
      const extra = [...disposed].filter((id) => !pinned.has(id));
      if (extra.length) throw new Error(`complete handoff includes non-source thread(s) ${extra.join(", ")}`);
    }
  }
  // A review-body order pins one review: the handoff needs its entry, and the live body must still be the pinned one.
  let reviewId: string | null = null;
  let reviewBodySha256: string | null = null;
  let reviewCommitId: unknown = null;
  const reviewRead = (order.requiredReads ?? []).find((read: Json) => read?.kind === "review-body");
  if (reviewRead) {
    const bytes = await readFile(reviewRead.path);
    const snapshot = JSON.parse(bytes.toString("utf8"));
    if (!bytesMatchReadSha256(bytes, reviewRead.sha256) || sha256Hex(snapshot).slice(7) !== order.authority?.sourceDigest) {
      throw new Error(`the work order's review snapshot ${reviewRead.path} differs from the sha256 or authority.sourceDigest the work order binds`);
    }
    reviewId = snapshot.reviewId;
    reviewBodySha256 = snapshot.bodySha256;
    reviewCommitId = snapshot.commitId ?? null;
    const foreign = handoff.dispositions.filter((entry) => entry.reviewId && entry.reviewId !== reviewId).map((entry) => entry.reviewId);
    if (foreign.length) throw new Error(`the handoff carries disposition entries for review(s) ${foreign.join(", ")}, not the pinned review ${reviewId}; remove them from the work order's outputRef`);
    // GATE-EXEC-FIXER-DISPOSITION-BOUNDARY: a review-body order has no thread to reply to or resolve.
    const stray = handoff.dispositions.filter((entry) => entry.reviewId !== reviewId);
    if (stray.length) throw new Error(`the handoff for review-body order ${reviewId} must hold exactly one entry for the pinned review; remove the ${stray.length} other entr${stray.length === 1 ? "y" : "ies"} (a review-body order has no thread to reply to or resolve) from the work order's outputRef`);
    if (!handoff.dispositions.some((entry) => entry.reviewId === reviewId)) {
      throw new Error(`missing_from_handoff: the handoff has no disposition entry for source review ${reviewId}; write { reviewId, fixingCommitSha, disposition } to the work order's outputRef`);
    }
    const live = (await listRestPrReviews({ repo: options.repo, pr: options.pr }, runtime)).find((review) => review?.node_id === reviewId);
    if (!live || createHash("sha256").update(String(live.body ?? ""), "utf8").digest("hex") !== snapshot.bodySha256) {
      throw new Error(`review ${reviewId} ${live ? "changed after the work order pinned its body" : "is gone from the PR"}; re-emit the work order: dev-loops-run scripts/loop/emit-fixer-work-order.mjs --review-id ${reviewId} (with the original --repo, --pr, --head-sha, --phase and --harness)`);
    }
  }
  if (!reviewRead && handoff.dispositions.some((entry) => entry.reviewId)) throw new Error("the handoff carries a reviewId entry but the work order pins no review body; remove the entry or re-emit the work order with --review-id");
  // GATE-EXEC-REMEDIATION-SITE-QUERY: the verifier checks the site coverage records a handoff carries.
  const actRead = (order.requiredReads ?? []).find((read: Json) => read?.kind === "act-list");
  let actList: Json = null;
  if (actRead) {
    try {
      const actBytes = await readFile(actRead.path);
      if (!bytesMatchReadSha256(actBytes, actRead.sha256)) {
        throw new Error(`the work order's act list ${actRead.path} differs from the sha256 the work order binds; it was rewritten after emission`);
      }
      actList = JSON.parse(actBytes.toString("utf8"));
    } catch (error: any) {
      if (/differs from the sha256/.test(error.message)) throw error;
      unreadUnlessMissing(error, runtime.onUnread);
      throw new Error(`Cannot read the work order's act list ${actRead.path}`);
    }
    if (order.authority?.sourceDigest && sha256Hex(actList).slice(7) !== order.authority.sourceDigest) {
      throw new Error("the work order's act list differs from authority.sourceDigest");
    }
    const dispositionCoverage = handoff.dispositions.filter((entry) => entry.fingerprint && (entry.sites || entry.returnedSites || entry.noSitesReason));
    const coverage = [...(handoff.siteCoverage ?? []), ...dispositionCoverage];
    // A PR-body item is not an act item here (ADR 0271), so its records are not checked; the next gate round verifies the body.
    const gaps = siteCoverageGaps(actList.map((item: Json, i: number) => ({ ...item, ref: item.ref ?? `act-${i + 1}` })).filter((_: unknown, i: number) => !isDeltaBodyItem(actList[i])), coverage);
    // The fix commit stands and this act-list check is advisory (ADR 0155); the next gate round judges the stated surfaces.
    const recovery = `the pushed fix commit stands and this act-list check is advisory (ADR 0155); do not re-dispatch this fixer order, run ${renderCliText(`node <dev-loops-package-root>/cli/index.mjs loop gate-coordination --repo ${options.repo} --pr ${options.pr}`)} to route the next ${order.gate ?? "gate"} round at the pushed head`;
    if (gaps.length > 0) throw Object.assign(new Error(`GATE-EXEC-REMEDIATION-SITE-QUERY: the disposition handoff leaves site coverage incomplete: ${gaps.join("; ")}; recovery: ${recovery}`), { recovery });
  }
  return {
    handoff,
    order,
    actList,
    // The handoff normalizer drops `declined`: the fingerprints or thread ids the fixer declined.
    declined: (Array.isArray(raw.declined) ? raw.declined : []).map((item: Json) => item?.id),
    // The normalizer drops `ciState` too: a green handoff has none.
    ciState: raw.ciState,
    orderHeadSha: order.headSha,
    operatorFocus: order.operatorFocus,
    operatorFocusDigest: order.operatorFocusDigest,
    reviewId,
    reviewBodySha256,
    reviewCommitId,
    source: order.source,
    bindActiveFixer,
    delivery: { workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity },
  };
}

// Builds the { threadId -> replyBodies[] } / isResolved liveThreads shape
// evaluateFixerDisposition needs from one captureParsedReviewThreads() snapshot.
function buildLiveThreads(parsed: Json) {
  return parsed.threads.map((thread: Json) => ({
    threadId: thread.id,
    isResolved: thread.isResolved,
    replyBodies: parsed.comments.filter((comment: Json) => comment.threadId === thread.id).map((comment: Json) => comment.body),
  }));
}

// Historical coordinates belong to the authenticated root, never the live (possibly shifted) line.
// ADR 0330: X to H holding only a proven base-only merge leaves a thread site unchanged; the check runs at most once per call.
export async function assertDescendantThreadSites({ repo, pr, candidateHead, headSha, handoff, parsed, repoRoot, baseRef, baseOnlyMergeCarries = fixerEmitCarryAccepts }: Json, { env, runChild }: Pick<Runtime, "env"> & { runChild: typeof defaultRunChild }) {
  const gitEnv = { ...gitEnvNoDirOverrides(env), GIT_DIFF_OPTS: undefined };
  const quietGit = (...args: string[]) => runChild("git", ["-C", repoRoot, "--literal-pathspecs", ...args], gitEnv, undefined, { timeoutMs: 60_000 }).catch(() => ({ code: 1, stdout: "" }));
  let carry: Promise<boolean> | null = null;
  const carried = () => carry ??= (async () => {
    if (!baseRef || candidateHead === headSha) return false;
    try {
      if (!await baseOnlyMergeCarries({ originHead: candidateHead, headSha, baseRef, repoRoot })) return false;
      const mergeBase = await quietGit("merge-base", headSha, baseRef);
      if (mergeBase.code !== 0) return false;
      // The predicate compares endpoints only: a PR-own touch and revert must still refuse.
      const own = await quietGit("rev-list", "--no-merges", "--count", `${candidateHead}..${headSha}`, `^${mergeBase.stdout.trim()}`);
      return own.code === 0 && own.stdout.trim() === "0";
    } catch { return false; }
  })();
  for (const entry of handoff.dispositions.filter((entry: Json) => entry.threadId && FIXER_COMMIT_CLAIM_KINDS.includes(entry.disposition))) {
    const refuse = (reason: string, changed = false) => { throw new Error(`thread_site_${changed ? "changed" : "unverifiable"}: ${entry.threadId} (${candidateHead} -> ${headSha}): ${reason}; on a ready PR run pre_approval_gate with this open thread in --known-findings; on a draft PR run the next draft_gate round with this thread in --known-findings`); };
    const git = async (...args: string[]) => {
      const result = await runChild("git", ["-C", repoRoot, "--literal-pathspecs", ...args], gitEnv).catch(() => refuse("history unavailable"));
      if (result.code !== 0) refuse("history unavailable");
      return result.stdout.trim();
    };
    const root = parsed.comments.filter((comment: Json) => comment.threadId === entry.threadId)
      .sort((a: Json, b: Json) => Number(a.databaseId) - Number(b.databaseId))[0];
    if (!root || !/^\d+$/.test(String(root.databaseId))) refuse("root identity unavailable");
    const site = await readReviewComment({ repo, commentId: root.databaseId }, { env, runChild }).catch(() => refuse("historical root unreadable"));
    if (!site ||String(site.id) !== String(root.databaseId) || site.node_id !== root.id || site.in_reply_to_id
      || site.pull_request_url !== `https://api.github.com/repos/${repo}/pulls/${pr}`) refuse("historical root identity mismatch");
    let start = site.original_start_line ?? site.original_line, end = site.original_line;
    if (site.side !== "RIGHT" || site.original_start_line != null && site.start_side !== "RIGHT"
      || !Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start
      || !normalizeFullHeadSha(site.original_commit_id) || typeof site.path !== "string" || !site.path
      || path.isAbsolute(site.path) || site.path.split("/").includes("..")) refuse("unsupported historical coordinates");
    const walk = async (from: string, to: string, rejectOverlap: boolean) => {
      if (from === to) return;
      await git("merge-base", "--is-ancestor", from, to);
      const commits = (await git("rev-list", "--reverse", "--ancestry-path", `${from}..${to}`)).split("\n").filter(Boolean);
      let parent = from;
      for (const commit of commits) {
        const parents = (await git("rev-list", "--parents", "-n", "1", commit)).split(" ");
        if (parents.length !== 2 || parents[1] !== parent) refuse("nonlinear history");
        const patch = await git("diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-algorithm=myers", "--no-indent-heuristic", "--unified=0", "--inter-hunk-context=0", parent, commit, "--", site.path);
        if (/^(?:Binary files |GIT binary patch$|(?:deleted file mode|new file mode|old mode|new mode) \d+$)/m.test(patch)) refuse("site file replaced, deleted or binary");
        let offset = 0;
        for (const hunk of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
          const oldStart = Number(hunk[1]) + offset, oldCount = Number(hunk[2] ?? 1), newCount = Number(hunk[4] ?? 1);
          const delta = newCount - oldCount;
          const overlap = oldCount ? oldStart <= end && oldStart + oldCount - 1 >= start : oldStart >= start && oldStart < end;
          if (overlap) {
            if (rejectOverlap) refuse("later commit overlaps the thread range", true);
            if (!newCount) refuse("fix removed the historical range");
            start = Math.min(start, Number(hunk[3]));
            end = Math.max(Number(hunk[3]) + newCount - 1, end + delta);
          } else if (oldStart < start) { start += delta; end += delta; }
          offset += delta;
        }
        parent = commit;
      }
      if (parent !== to) refuse("incomplete history");
    };
    await git("cat-file", "-e", `${site.original_commit_id}:${site.path}`);
    await walk(site.original_commit_id, candidateHead, false);
    if (await carried() && (await quietGit("diff", "--quiet", "--no-ext-diff", "--no-textconv", candidateHead, headSha, "--", site.path)).code === 0) continue;
    await walk(candidateHead, headSha, true);
  }
}

const REPORT_PATH_NEEDS_CHECK_ERROR = "--report-path is valid only with --check; pass --check, or drop --report-path";

// Final-on-write join report (ADR 0223): published once per successful step-6 run, last and atomically, so a file at reportPath is always final.
export async function publishReport(reportPath: string, report: unknown) {
  const temporary = `${reportPath}.tmp-${process.pid}-${randomUUID()}`;
  await mkdir(path.dirname(reportPath), { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    // First write wins: link refuses on EEXIST, so a later --check run cannot replace a report that a join may already have consumed.
    await link(temporary, reportPath).catch((error) => {
      if (error?.code === "EEXIST") throw new Error(`--report-path ${reportPath} already holds the final report of an earlier run and is never replaced; the join already consumed it. Read that report, or re-emit the work order for a new joinRef`);
      throw error;
    });
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function verifyFixerDisposition(options: VerifyOptions, deps: Runtime = {}) {
  if (options.reportPath === undefined) return verifyFixerDispositionCore(options, deps);
  if (!options.check) throw new Error(REPORT_PATH_NEEDS_CHECK_ERROR);
  const planPath = path.resolve(deps.repoRoot ?? process.cwd(), options.fixerPlan);
  const outputRef = await readFile(planPath, "utf8").then((text) => JSON.parse(text)?.workOrder?.outputRefs?.[0]).catch(() => undefined);
  if (typeof outputRef !== "string" || outputRef === "") throw new Error(`--report-path needs the emitted fixer plan ${planPath} to be readable JSON with a string workOrder.outputRefs[0]; pass --fixer-plan <the emitted fixer plan> and --report-path <outputRef>.report`);
  if (!path.isAbsolute(options.reportPath)) throw new Error("--report-path must be an absolute path; pass <outputRef>.report from the emitted fixer plan (joinRef)");
  // Compare through the real parent directory so a symlinked alias (macOS /tmp vs /private/tmp) cannot name a protected file.
  const canonical = (file: string) => path.join(realpathNearestExisting(path.dirname(file)), path.basename(file));
  const protectedFiles = [planPath, ...(typeof outputRef === "string" ? [outputRef] : [])];
  if (protectedFiles.some((file: string) => canonical(file) === canonical(options.reportPath!))) { // cast: the early return above handled a missing reportPath.
    throw new Error(`--report-path ${options.reportPath} equals the fixer plan or its outputRef; pass ${typeof outputRef === "string" ? fixerReportPath(outputRef) : "<outputRef>.report"} (the emitted joinRef)`);
  }
  let result;
  try {
    result = await verifyFixerDispositionCore(options, deps);
  } catch (error: any) {
    // The original refusal always propagates; a failed publish must not replace it. A ci_pending refusal publishes nothing: the rerun after CI settles publishes the one final report.
    if (!error?.ciPending) await publishReport(options.reportPath, { ok: false, outcome: "refused", error: error instanceof Error ? error.message : String(error), recovery: typeof error?.recovery === "string" ? error.recovery : undefined }).catch(() => {});
    throw error;
  }
  await publishReport(options.reportPath, { ...result, outcome: result.complete ? "complete" : "incomplete" });
  return result;
}

async function verifyFixerDispositionCore(
  options: VerifyOptions,
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild, repoRoot = process.cwd() }: Runtime = {},
) {
  if (options.tmpRoot) assertTmpRootOutsideLinkedWorktree(path.resolve(repoRoot, options.tmpRoot), repoRoot);
  const tmpRoot = options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot);
  const logPath = buildLogPath({ repo: options.repo, pr: options.pr, gate: "fixer-disposition", headSha: options.headSha, tmpRoot });
  const fullPath = path.resolve(repoRoot, logPath);
  const runtime = { env, ghCommand, runChild };
  // Loaded before the checkpoint, reply and resolve writes, so a broken file refuses on a green head too.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const { handoff, orderHeadSha, operatorFocus, operatorFocusDigest, reviewId, reviewBodySha256, reviewCommitId, source, delivery, bindActiveFixer } = await loadDeliveredHandoff(options, { repoRoot, receiptTmpRoot: path.resolve(repoRoot, tmpRoot), runtime });
  // The observed head must be the live PR head, never a caller claim.
  let liveError = "";
  const livePayload = await viewPr({ repo: options.repo, pr: options.pr, fields: "headRefOid,statusCheckRollup,baseRefName" }, { env, runChild })
    .then((read) => read.pr, (error) => { liveError = error.message; return null; });
  const liveHead = livePayload?.headRefOid ?? null;
  const baseRef = typeof livePayload?.baseRefName === "string" && livePayload.baseRefName ? `origin/${livePayload.baseRefName}` : undefined;
  // Same PR-visible filter as wait-pr-checks (probe-ci-status.mjs): runs outside the rollup never block step 5.
  const prVisibleCheckNames = (Array.isArray(livePayload?.statusCheckRollup) ? livePayload.statusCheckRollup : [])
    .map((entry: Json) => entry?.name || entry?.context).filter((name: unknown): name is string => typeof name === "string" && name.length > 0);
  if (liveHead !== options.headSha) {
    throw new Error(`--head-sha ${options.headSha} is not the live PR head ${liveHead ?? `(unreadable: ${liveError})`}; refresh the PR state before verifying`);
  }
  // A refused handoff writes no checkpoint: capture and assert before the write.
  const initialSnapshot = await captureParsedReviewThreads({ repo: options.repo, pr: options.pr }, runtime);
  // workOrderDigest drops absolute-path strings, so the focus is not fully covered by it; check the focus against its own digest.
  if ((operatorFocusDigest ?? null) !== (operatorFocusDigestEntry(operatorFocus).operatorFocusDigest ?? null)) {
    throw new Error(`--fixer-plan "${options.fixerPlan}" operatorFocus does not match its operatorFocusDigest; the plan was edited after emission, re-emit it`);
  }
  if (handoff.headSha !== options.headSha) {
    if (source === "act-list") throw new Error("thread_site_unverifiable: a descendant ACT delivery is not verifiable; on a ready PR run pre_approval_gate with the open threads in --known-findings; on a draft PR run the next draft_gate round with the threads in --known-findings");
    const contained = await isCommitContainedByHead({ repo: options.repo, commitSha: handoff.headSha, headSha: options.headSha }, runtime);
    if (!contained.contained) throw new Error(`candidate is not contained by the observed head: ${contained.reason}; run a full gate round`);
    await assertDescendantThreadSites({ ...options, baseRef, candidateHead: handoff.headSha, handoff, parsed: initialSnapshot, repoRoot }, runtime);
    // Catch movement during the historical proof before checkpoints or GitHub writes.
    const current = await viewPr({ repo: options.repo, pr: options.pr, fields: "headRefOid" }, { env, runChild }).catch(() => null);
    if (current?.pr.headRefOid !== options.headSha)throw new Error("live head changed during thread-site proof; refresh and run a full gate round");
  }
  if (source) {
    // A used-up limit leaves the checks unreadable, so it refuses ci_unknown and keeps its code and reset time.
    const observeCi = (headSha: string) => observeHeadCiSignals({ repo: options.repo, headSha, prVisibleCheckNames }, runtime).catch((error) => {
      if (error?.code !== "RATE_LIMITED") throw error;
      throw Object.assign(new Error(`ci_unknown: GitHub rate limit exceeded, reset time ${error.resetAt ?? "not reported"}; checks at ${headSha} are unreadable; resolve no thread, hand back ci_unknown`), { code: error.code, resetAt: error.resetAt });
    });
    // A red head resolves nothing: the fixer hands back ci_failed with these check names.
    const ci = await observeCi(options.headSha);
    const failed = [...(ci.checkRuns.visibleSignal?.failureDetails ?? []), ...ci.statuses.statusFailures.map((s) => s.name)];
    if (failed.length > 0) throw new Error(`ci_failed: checks are red at ${options.headSha} (${failed.join(", ")}); resolve no thread, hand back ci_failed with these check names`);
    // Fail closed: only an observed, settled-green head may resolve threads.
    const state = !ci.checkRuns.ok || !ci.statuses.ok ? "unreadable"
      : normalizeHeadScopedCiContract({
        checkRunsStatus: ci.checkRuns.visibleSignal.status,
        commitStatus: ci.statuses.commitStatus,
        checkRunsUnsupportedCompleted: ci.checkRuns.visibleSignal.unsupportedCompleted,
      }).overallStatus;
    const emptyHead = state === "none" && ci.checkRuns.nonLoopDerivedCount === 0 && ci.statuses.nonLoopDerivedCount === 0;
    // A pushed head can look check-less before its checks register: the order head shows whether the PR runs CI at all.
    let orderHeadRunsCi = false, orderCiUnreadable = false;
    if (emptyHead && orderHeadSha !== options.headSha) {
      const orderCi = await observeCi(orderHeadSha);
      orderCiUnreadable = !orderCi.checkRuns.ok || !orderCi.statuses.ok;
      // cast (both `!`): a readable observation holds both counts.
      orderHeadRunsCi = !orderCiUnreadable && (orderCi.checkRuns.nonLoopDerivedCount! > 0 || orderCi.statuses.nonLoopDerivedCount! > 0);
    }
    // A head with no check runs and no statuses besides the loop-derived gate-evidence is settled unless the repository declares ci.headsNeverCheckless; anything else must be green.
    const checkless = emptyHead && !orderHeadRunsCi && !orderCiUnreadable
      && prVisibleCheckNames.every((name: string) => LOOP_DERIVED_CI_CHECK_NAMES.includes(name));
    const neverCheckless = state !== "success" && checkless && config.ci?.headsNeverCheckless === true;
    if (state !== "success" && (!checkless || neverCheckless)) {
      const code = orderHeadRunsCi || state === "pending" || neverCheckless ? "ci_pending" : "ci_unknown";
      const shown = code === "ci_pending" ? "pending" : state;
      // cast: scriptCommand reads a file URL as well as a path.
      const recovery = code === "ci_pending"
        ? `run ${scriptCommand(new URL("./wait-pr-checks.mts", import.meta.url) as unknown as string)} --repo ${options.repo} --pr ${options.pr} --timeout ${DELIVERY_WAIT_SECONDS} --no-claim (re-issue it while it prints pending), then rerun this verifier command unchanged; a ci_pending refusal publishes no report`
        : "";
      const orderRead = orderCiUnreadable ? ` (the CI of order head ${orderHeadSha} could not be read)` : "";
      throw Object.assign(new Error(`${code}: checks at ${options.headSha} are ${shown}${orderRead}, not settled green; resolve no thread, hand back ${code}${recovery && `; recovery: ${recovery}`}`), code === "ci_pending" ? { ciPending: true, recovery } : {});
    }
  }
  if (!options.check) {
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, `${JSON.stringify({ ...handoff, ...delivery, headSha: options.headSha }, null, 2)}\n`, "utf8");
  }

  const tackledShas = [...new Set(
    handoff.dispositions
      .filter((entry) => FIXER_COMMIT_CLAIM_KINDS.includes(entry.disposition))
      .map((entry) => entry.fixingCommitSha),
  )];
  const containment = await buildContainmentMap(tackledShas, { repo: options.repo, headSha: options.headSha }, runtime);

  // A review-body fix must be strictly after the reviewed commit; an unknown or non-ancestor review commit fails closed.
  const fixAfterReview: Record<string, boolean> = {};
  for (const sha of new Set(handoff.dispositions.filter((entry) => entry.reviewId && entry.disposition === FIXER_DISPOSITION_KIND.TACKLED).map((entry) => entry.fixingCommitSha))) {
    fixAfterReview[sha] = typeof reviewCommitId === "string" && (await isCommitContainedByHead({ repo: options.repo, commitSha: reviewCommitId.toLowerCase(), headSha: sha, requireAhead: true }, runtime)).contained;
  }

  let liveSnapshot = initialSnapshot;
  const evaluate = async () => evaluateFixerDisposition({
    handoff,
    liveThreads: buildLiveThreads(liveSnapshot),
    containment,
    fixAfterReview,
    liveReviews: await readReviewMarkerCommits(reviewId ? [reviewId] : [], options, runtime),
  });
  let evaluation = await evaluate();

  const actions: Action[] = [];
  const markerFailures: MarkerFailure[] = [];
  // Only progress steps that ARE authorized (commit contained) and that are
  // actually actionable via reply/resolve; commit_not_contained and
  // missing_from_handoff never trigger a mutation (Non-goals: a SHA alone, or
  // a claim with no ledger entry, is never evidence).
  const entryFor = (threadId: string | undefined) => handoff.dispositions.find((candidate) => candidate.threadId === threadId);
  const actionable = evaluation.incomplete.filter((entry) => entry.threadId && (
    entry.failedStep === FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING
    || entry.failedStep === FIXER_DISPOSITION_FAILED_STEP.NOT_RESOLVED
  ));
  if (!options.check && actionable.length > 0) {
    // Copilot resolves its own outdated thread on a fix push; that thread still needs the evidenced reply.
    // Only actionable threads are planned, so an unrelated thread cannot abort the run.
    const actionableIds = new Set(actionable.map((entry) => entry.threadId));
    const threads = initialSnapshot.threads.filter((thread) => actionableIds.has(thread.id));
    const { matchedTargets } = planBatchReplyTargets({ ...initialSnapshot, threads }, "all", { includeResolved: true });
    const commentIdByThreadId = new Map(matchedTargets.map((target) => [target.threadId, target.commentId]));
    for (const entry of actionable) {
      try {
        if (entry.failedStep === FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING) {
          // A REST comment is only required here: this branch is the one that
          // actually posts a reply, so a missing/filtered commentId means
          // there is nothing to reply to.
          const commentId = commentIdByThreadId.get(entry.threadId!); // cast: `actionable` keeps only entries with a threadId.
          if (commentId === undefined) {
            actions.push({ threadId: entry.threadId, ok: false, error: "no matching comment found to reply to" });
            continue;
          }
          // Ordering: containment already verified above; post the one
          // evidenced reply and, on an open thread, resolve in the same call
          // (resolveThread asserts isResolved before returning).
          // cast: an actionable thread has a comment in this snapshot, so the thread is in it.
          const resolve = !initialSnapshot.threads.find((thread) => thread.id === entry.threadId)!.isResolved;
          await replyAndMaybeResolve(
            {
              repo: options.repo,
              pr: options.pr,
              commentId,
              threadId: entry.threadId,
              // cast: an actionable thread has a handoff entry; a thread without one is `missing_from_handoff`.
              body: composeFixerReplyBody(entryFor(entry.threadId)!),
              resolve,
              // cast: replyAndMaybeResolve has no types yet and infers `null` from its default.
              validatedSnapshot: initialSnapshot as unknown as null,
            },
            runtime,
          );
          actions.push({ threadId: entry.threadId, ok: true, step: resolve ? "replied_and_resolved" : "replied" });
        } else {
          // A commit-evidenced reply already exists live (idempotent re-entry
          // after a reply-succeeded/resolve-failed partial run) — resolve only,
          // never post a second reply. resolveThread needs only threadId, so a
          // missing/filtered commentId must never block this path.
          await resolveThread(entry.threadId!, runtime); // cast: `actionable` keeps only entries with a threadId.
          actions.push({ threadId: entry.threadId, ok: true, step: "resolved" });
        }
      } catch (error) {
        actions.push({ threadId: entry.threadId, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    // Live re-read verify (invariant step 5): re-fetch rather than trust the
    // mutation responses, so a resolve that silently didn't stick still
    // surfaces as incomplete.
    liveSnapshot = await captureParsedReviewThreads({ repo: options.repo, pr: options.pr }, runtime);
    evaluation = await evaluate();
  }
  // A review body has no thread: post the one marker comment that cites the fixing commit, then re-read it. A live marker means nothing is posted.
  const postedBy = new Map<string, { login: string; trusted: boolean }>();
  const unreplied = evaluation.incomplete.filter((entry) => entry.reviewId === reviewId && entry.failedStep === FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING);
  if (!options.check && unreplied.length > 0) {
    const untrustedMarker = (id: string | undefined, expectedCommit: string | null, author: string) => ({ reviewId: id, expectedCommit, failedStep: FIXER_DISPOSITION_FAILED_STEP.MARKER_AUTHOR_UNTRUSTED, error: `the marker comment by ${author} for review ${id} is not by a trusted author (OWNER, MEMBER or COLLABORATOR); post the marker as an OWNER, MEMBER or COLLABORATOR identity and run the verifier under that identity; re-running under this identity changes nothing` });
    const existing = await readReviewBodyMarkers([reviewId!], options, runtime); // cast: only a review-body run has `unreplied` entries.
    for (const { reviewId: id, expectedCommit } of unreplied) {
      // A marker for this review and commit that is live but not trusted never counts: post no second one.
      const matches = existing.filter((marker) => marker.reviewId === id && marker.fixSha === expectedCommit!.toLowerCase()); // cast: a `reply_missing` entry names its commit.
      // Only this verifier's own untrusted marker blocks the post, wherever it sits in the comment order; a foreign untrusted marker must not lock out a trusted verifier. An unreadable login fails closed: no post.
      const ownLogin = matches.some((marker) => !marker.trusted) ? await resolveAuthenticatedLogin(runtime).catch(() => null) : null;
      const prior = matches.find((marker) => marker.trusted || ownLogin === null || (marker.author ?? "").toLowerCase() === ownLogin.toLowerCase());
      if (prior) {
        if (!prior.trusted) markerFailures.push(untrustedMarker(id, expectedCommit, prior.author ?? "an unknown identity"));
        continue;
      }
      try {
        // The body was checked once at load; re-check it now, so an edit made since then is never marked addressed.
        const liveReview = (await listRestPrReviews({ repo: options.repo, pr: options.pr }, runtime)).find((review) => review?.node_id === id);
        if (!liveReview || createHash("sha256").update(String(liveReview.body ?? ""), "utf8").digest("hex") !== reviewBodySha256) {
          throw new Error(`review ${id} ${liveReview ? "changed after the work order pinned its body" : "is gone from the PR"}; re-emit the work order: dev-loops-run scripts/loop/emit-fixer-work-order.mjs --review-id ${id} (with the original --repo, --pr, --head-sha, --phase and --harness)`);
        }
        const body = `<!-- dev-loops:review-body-disposition review=${id} fix=${expectedCommit} -->\nAddressed review ${id} in commit ${expectedCommit}.`;
        // The trust decision reads the POST response, not a comment list that can lag behind the write.
        const { comment } = await postIssueComment({ repo: options.repo, issue: options.pr, body }, { env, run: runChild });
        postedBy.set(id!, { login: comment?.user?.login || "the posting identity", trusted: isTrustedDispositionAuthor(comment) }); // cast: an `unreplied` entry names its review.
        actions.push({ reviewId: id, ok: true, step: "marker_comment_posted" });
      } catch (error) {
        actions.push({ reviewId: id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    evaluation = await evaluate();
    for (const { reviewId: id, expectedCommit } of evaluation.incomplete.filter((entry) => entry.reviewId === reviewId && entry.failedStep === FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING && postedBy.has(entry.reviewId))) {
      const { login, trusted } = postedBy.get(id!)!; // cast (both `!`): the filter above kept only posted review ids.
      markerFailures.push(trusted
        ? { reviewId: id, expectedCommit, failedStep: FIXER_DISPOSITION_FAILED_STEP.REPLY_MISSING, error: `the trusted marker comment by ${login} for review ${id} is not listed yet; re-run the verifier` }
        : untrustedMarker(id, expectedCommit, login));
    }
  }

  const incomplete = [...evaluation.incomplete, ...markerFailures];
  const activeFixer = evaluation.ok ? undefined : await bindActiveFixer(false);
  if (!options.check && evaluation.ok && markerFailures.length === 0) {
    await writeFile(fullPath, `${JSON.stringify({ ...handoff, ...delivery, headSha: options.headSha, complete: true }, null, 2)}\n`, "utf8");
  }
  return {
    // A review-body marker that failed to post or is untrusted is not delivered: nonzero exit naming the review.
    ok:markerFailures.length === 0,
    ...(markerFailures.length ? { error: markerFailureReason(markerFailures) } : {}),
    repo: options.repo,
    pr: options.pr,
    headSha: options.headSha,
    checkpointPath: options.check ? null : logPath,
    complete: evaluation.ok && markerFailures.length === 0,
    ...(activeFixer ? { activeFixer } : {}),
    incomplete,
    forbiddenActions: evaluation.forbiddenActions,
    nextAction: evaluation.nextAction,
    reason: markerFailures.length > 0 ? markerFailureReason(markerFailures) : evaluation.reason,
    actions,
  };
}

// A review-body failure names the review and carries its own remedy.
function markerFailureReason(failures: MarkerFailure[]) {
  return failures.map((failure) => `review ${failure.reviewId}: ${failure.failedStep}: ${failure.error}`).join("; ");
}

async function main() {
  let options: VerifyOptions;
  try {
    options = parseVerifyFixerDispositionCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const fieldsError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent });
  if (fieldsError !== undefined) {
    process.exitCode = fieldsError;
    return;
  }
  const jqError = preflightJqFilter(options.jq);
  if (jqError !== undefined) {
    process.exitCode = jqError;
    return;
  }
  try {
    const result = await verifyFixerDisposition(options);
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
export { loadDeliveredHandoff };

/**
 * The delivered fix of the act-list draft_gate fixer order of head `reviewedHeadSha`: a handoff at a commit other than that head and contained in
 * `fixedHeadSha`. Returns the fingerprints its act list `covered` and the ids the fixer `declined`; throws when no delivered fix exists.
 */
export async function loadDraftFixDelivery({ repo, pr, reviewedHeadSha, fixedHeadSha }: { repo: string; pr: number; reviewedHeadSha: string; fixedHeadSha: string }, { repoRoot, runtime = {} }: { repoRoot: string; runtime?: Runtime }) {
  const tmpRoot = resolveGateArtifactTmpRoot(repoRoot);
  const fixerPlan = path.join(tmpRoot, "gate-fixer", repoSlugFor(repo), `pr-${pr}`, "fixer-emit-plan.json");
  const lower = (sha: unknown) => String(sha ?? "").trim().toLowerCase();
  const { handoff, order, actList, declined, ciState } = await loadDeliveredHandoff({ repo, pr, headSha: fixedHeadSha, fixerPlan }, { repoRoot, receiptTmpRoot: tmpRoot, runtime });
  if (ciState !== undefined) throw new Error("the handoff is pending, so the fixer did not show green CI");
  // A completion order re-enters at a later head: its root heads name the head the act list was emitted for.
  if (order.source !== "act-list" || order.gate !== "draft_gate" || lower(order.completesExecution?.heads?.[0] ?? order.headSha) !== lower(reviewedHeadSha)) {
    throw new Error("the active fixer plan is not the act-list draft_gate order of the reviewed head");
  }
  const fixed = lower(handoff.headSha);
  if (fixed === lower(reviewedHeadSha)) throw new Error("the handoff names the reviewed head, so no fix was pushed");
  if (fixed !== lower(fixedHeadSha)) {
    const relation = await isCommitContainedByHead({ repo, commitSha: fixed, headSha: fixedHeadSha }, runtime);
    if (!relation.contained) throw new Error(relation.reason!); // cast: a refused containment carries its reason.
  }
  return { covered: new Set((actList ?? []).flatMap((item: Json) => [item.fingerprint, ...(item.clusterFingerprints ?? [])])), declined: new Set(declined) };
}

/**
 * GATE-EXEC-NO-DEAD-END: the one decision of the low-only draft exit, read by the detector and the converged poster.
 * `findings` is the judged ledger of the reviewed head (`specDigest` its spec identity), `actItems` its accepted findings. `bodyRead` locates the
 * reviewed PR-body read. Returns `{ ok: true }`, with `unchangedBodyShas` when a PR-body item is accepted, or `{ ok: false, refusal, reason }`.
 */
export async function checkLowOnlyDraftExit(
  { repo, pr, reviewedHeadSha, fixedHeadSha, findings, actItems, specDigest }: { repo: string; pr: number; reviewedHeadSha: string; fixedHeadSha: string; findings: Json; actItems: Json[]; specDigest: Parameters<typeof refuseOpenHumanDecision>[2] },
  { repoRoot, runtime = {}, bodyRead = {}, focusFlag = "" }: { repoRoot: string; runtime?: Runtime; bodyRead?: { findingsLedger?: string; contextTmpRoot?: string }; focusFlag?: string },
) {
  const no = (refusal: string, reason: string) => ({ ok: false, refusal, reason, recovery: `run \`loop gate-coordination --repo ${repo} --pr ${pr}${focusFlag}\` and run the next draft_gate round it names` });
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  if (actItems.length === 0) return no("no_accepted_finding", "the round holds no accepted finding");
  if (!isFullyJudged(findings)) return no("unjudged_round", "the round's ledger is not fully judged");
  if (findings.some((f: Json) => f.pendingHumanDecision)) return no("pending_human_decision", "a human decision is pending on the round");
  const round = { repo, pr, gate: "draft_gate", headSha: reviewedHeadSha };
  try {
    for (const tmpRoot of new Set([undefined, ledgerTmpRoot(bodyRead.findingsLedger)])) {
      await refuseOpenHumanDecision({ ...round, tmpRoot }, repoRoot, specDigest, "no converged verdict is posted");
    }
  } catch (error) {
    return no("pending_human_decision", message(error));
  }
  const above = actItems.find((item) => !isLowOnlyActItem(item));
  if (above) return no("above_low", `accepted finding ${JSON.stringify(above.summary)} is not low or nit`);
  try {
    const { covered } = await loadDraftFixDelivery({ repo, pr, reviewedHeadSha, fixedHeadSha }, { repoRoot, runtime });
    const missed = actItems.find((item) => !isDeltaBodyItem(item) && !covered.has(fingerprintFinding(item)));
    if (missed) throw new Error(`the fixer's act list does not cover accepted finding ${JSON.stringify(missed.summary)}`);
  } catch (error) {
    return no("no_delivered_fix", message(error));
  }
  if (!actItems.some(isDeltaBodyItem)) return { ok: true };
  try {
    const digest = await readReviewedBodySha256({ ...round, ...bodyRead }, reviewedHeadSha, repoRoot, runtime.onUnread);
    if (!digest) throw new Error(`no round context records a pr-body read at ${reviewedHeadSha}, so the PR-body edit cannot be shown`);
    return { ok: true, unchangedBodyShas: await readReleasedBodyDigest({ ...round, tmpRoot: bodyRead.contextTmpRoot }, reviewedHeadSha, digest, repoRoot, runtime.onUnread) };
  } catch (error) {
    return no("body_read_unrecorded", message(error).replace(/^body_read_unrecorded: /, ""));
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseVerifyFixerDispositionCliArgs(process.argv.slice(2)).help);
  await main();
}
