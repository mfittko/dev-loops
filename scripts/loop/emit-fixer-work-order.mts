#!/usr/bin/env node
/**
 * Fixer role of the work-order pull protocol (ADR 0106): the deterministic
 * producer of the fixer's work order and the `fixer` role adapter that
 * pull-work-order.mjs selects by the ref's `fixer:` prefix. Serializer, envelope,
 * reader and receipt stay in _work-order-protocol.mjs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readPrBranchFacts } from "@dev-loops/core/github/ci-reads";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { configLoadFailure, loadDevLoopConfig, resolveGateConfig } from "@dev-loops/core/config";
import { resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { GATE_FULL_LABEL } from "@dev-loops/core/loop/gate-dispatch-policy";
import { findRetirementAfter } from "@dev-loops/core/loop/gate-round-retirement";
import { REVIEW_NODE_ID_PATTERN, isDeltaBodyItem } from "@dev-loops/core/loop/fixer-disposition";
import { formatCliError, isDirectCliRun, readJsonIfExists as readJson } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mts";
import { WorkOrderRefusal, assertDispatchAdapter, assertDispatchPayload, buildDispatchPayload, fixerReportPath, materializationHash, publishExecution, registerWorkOrderRole, renderTemplatePullRead, verifyPulledResult, workOrderDigest } from "../github/_work-order-protocol.mts";
import { assertContextReads, harnessKeys, pinRoleTemplate } from "../github/_role-template.mts";
import { OperatorFocusRefusal, closedFingerprints, operatorFocusDigestEntry, readOperatorFocusFile, renderOperatorFocusSection } from "./_operator-focus.mts";
import { CI_ACT_RETRY, Refusal, admitFixerItems, admitFixerSources } from "./_fixer-admission.mts";
import { decideFixerRoundAuthority } from "./_fixer-round-authority.mts";
import { buildLogPath, mapGateToConfigKey, repoSlugFor } from "../github/_gate-artifact-paths.mts";
import { GATE_NAMES, LIFECYCLE_GATES } from "../github/_gate-names.mts";
import { readGateFindingsLedger } from "../github/_round-ledger.mts";
import { renderRequiredReadLine } from "../github/_gate-context-reader.mts";
import { countCapRounds, isBaseMergeRound, readClosedPriorRoundLogs } from "../github/_gate-rounds.mts";
import { closureFromHeadOf, resolveCapRound, resolveDraftRoundCap } from "../github/_gate-round-cap.mts";
import { isBaseOnlyMergeSince } from "../lib/git-delta.mts";
import { fixerEmitCarryAccepts } from "../github/_carried-verdict.mts";
import { assertTmpRootOutsideLinkedWorktree, gitEnvNoDirOverrides, listWorktreeEntries, resolveGateArtifactTmpRoot, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { authenticateOriginalPlan, beginFixerEmission } from "../github/_fixer-emission-evidence.mts";
import { flattenPaginatedSlurp } from "../github/post-gate-findings.mts";
import { normalizePrReviewsPayload } from "../github/_round-ledger.mts";
import { listRestPrReviews } from "@dev-loops/core/github/pr-reads";
import { resolveTrustedEvidencePredicate } from "../github/_finding-markers.mts";
import { summarizeGateReviewCommentMarkers } from "@dev-loops/core/github/gate-verdict-comment";
import { isSanctionedCopilotReviewerLogin, isTrustedAssociation, isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { shellQuote } from "../_cli-primitives.mts";
import { resolveLatestCopilotReview } from "../github/_copilot-body-disposition.mts";
import { isCommitContainedByHead } from "../github/_commit-containment.mts";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
import { SMOKE_JOB_NAMES, failedCauseJobs, findHeadCiRun, isRerunnableAttempt, isSmokeOnly, isSmokeTimeoutOnlyRun, rerunCommand } from "../github/rerun-failed-ci.mts";
import { isGreenRun } from "@dev-loops/core/loop/copilot-ci-status";
import { readPrViewOnce } from "../github/_pr-view-memo.mts";
import { readImplementationAngleDiff, resolveImplementationAngles } from "./_self-check-items.mts";
import { evaluatePrSizeBudget } from "./check-size-budget.mts";

const USAGE = `Usage: emit-fixer-work-order.mjs --harness <claude|pi|codex> --repo <owner/name> --pr <n> --head-sha <sha> --phase full (--act-list-file <path> --gate <draft_gate|pre_approval_gate> | --threads-file <path> | --review-id <review node id> | --ci-file <path> [--act-list-file <path> --gate <draft_gate|pre_approval_gate>]) [--completion-only] [--reclaim-stale-lock] [--operator-focus-file <path>] [--tmp-root <path>] (--completion-only source: --act-list-file, --threads-file or --ci-file)
Derives the fixer's work order from typed sources: the gate act list (judge-pass --out)
or the unresolved review threads (capture-review-threads.mjs --repo --pr --unresolved --bodies --output <path>, a github-sourced capture bound to --repo and --pr).
--review-id <node id> takes the body of one PR
review (CHANGES_REQUESTED or COMMENTED) by an OWNER/MEMBER/COLLABORATOR human or by the latest Copilot review on the PR head,
read live from the PR and pinned as review-body.json; it refuses a bot other than Copilot, an empty body and an unknown ID,
and takes no --gate. --ci-file <path> takes the wait-pr-checks.mjs JSON of a red head (status and ciStatus
"failure", headSha equal to --head-sha, non-blank failedChecks[].name; the order carries the first 50 names cut at 200 characters and the omitted count) as a ci-failure source with the same shape:
its handoff is { headSha } (with the declined array when an act-list order declines an item, and "ciState": "pending" after a step 3 ci_pending) and joinRef is the outputRef. --gate applies only with --act-list-file, which may accompany --ci-file: the round's unposted act list (its verdict post was refused for red CI) then rides as a second act-list read and the fixer fixes both.
When every failed check is a smoke job (viewer-smoke, deck-smoke, article-smoke; the verify aggregator is ignored, a lone failed verify also takes the live read, because wait-pr-checks omits a cancelled job-timeout smoke job from failedChecks), the emitter reads the head CI run from GitHub (the not-green newest run across workflows; an ambiguous lookup emits the fixer order): it refuses and names scripts/github/rerun-failed-ci.mjs when every failed job timed out; it refuses and names scripts/github/rerun-failed-ci.mjs (which waits boundedly for the run) when the head CI run is not completed; at the third attempt or on a failed GitHub read it emits the fixer order.
--completion-only (--phase full, one --act-list-file, --threads-file or --ci-file source; no --operator-focus-file, the plan pins it; with --ci-file no --act-list-file or --gate, the plan pins the rider) re-enters the incomplete full plan on disk for delivery only: a --ci-file is the plan's original, unchanged CI file, whose headSha stays at the plan head (not --head-sha once the fix is pushed). It applies when the plan was pulled and its report is missing or predates the pull, and the local committed HEAD is the plan head or a descendant of it on a clean tree, and it emits an operation: complete order with empty allowedPaths that pushes that HEAD if the PR head is behind it, waits for CI and writes the handoff. Drift of the plan, its receipt, the source bytes, the branch or the tree refuses and writes nothing. A re-emission at the same head supersedes the earlier plan. --completion-only over an unpulled completion order refuses and names pulling its workOrderRef.
The fixer commits, pushes, waits for CI and writes { headSha } (a gate fix order adds the declined array when it declines an item; a step 3 ci_pending of an act-list, threads or ci-failure order writes it with "ciState": "pending"), and the next gate round judges the fix at the pushed head, except on the low-only draft exit of GATE-EXEC-NO-DEAD-END. The mutation authority is
the PR's own head branch (the headRefName of the pull request read) and the whole repository (allowedPaths is always ["."]). A PR head other than --head-sha refuses.
An --act-list-file source without --ci-file also refuses with verdict_not_posted until the --gate verdict review for --head-sha is posted on the PR (GATE-EXEC-POST-BEFORE-FIX; post it with dev-loops gate upsert-verdict --findings-ledger).
An --act-list-file of only PR-body items refuses with delta_body_only_act_set (no fixer commit applies; edit the PR body and post the body-only converged verdict). The coordinator owns the PR-body items of a mixed act list.
A fingerprint shared by an open PR-body item and an open fixer item refuses with mixed_act_fingerprint_ownership, including when --act-list-file accompanies --ci-file.
It writes the immutable work order under <tmp-root>/gate-fixer/<repo-slug>/pr-<N>/
(default: the main checkout's tmp/; an explicit --tmp-root inside a linked worktree is refused) and prints
{ ok, workOrderRef, workOrderDigest, executionIdentity, dispatchPrompt, dispatchPayload, planPath, joinRef, prBodyItems? }; prBodyItems ([{ fingerprint, summary, authorizedRemediation? }]) is present only when the act list mixes PR-body and code items.
A dead emitter's lock is reclaimed and reported as staleLockReclaimed; --reclaim-stale-lock also reclaims an empty, unparseable or invalid-record lock, or a live-pid lock, when lsof lists no process holding it. Another host's lock never reclaims.
A refusal prints { ok: false, refusal?, error, recovery? } with a typed refusal code (including emission_lock_held, ambiguous_source, invalid_act_list and stale_act_list on the --ci-file plus --act-list-file path, and original_receipt_invalid when the prior plan's pull receipt failed; recovery names the next command there, and for original_receipt_invalid it is an operator action); ledger_appeared means a gate round ledger appeared at the current head during a carried emit, so re-run the emit.
joinRef is the path for gate wait-for-units --artifact (with --after <planPath>): a review-body fixer's final-on-write report (<outputRef>.report), else the outputRef.
The work order pins its role template (the keyed section of its mode), stored under <tmp-root>/role-templates/, and names the bound template pull as its first required read (ADR 2482); acceptance needs the template receipt too.
Each run supersedes the previous emission for this PR. Dispatch the printed
dispatchPayload (the --harness adapter call carrying dispatchPrompt, plus the config-resolved model on the Claude or Pi payload when non-null) unchanged; an
unsupported harness refuses. The only operator input is --operator-focus-file, a JSON file { round?: string, items?: [{ fingerprint, decision }] }
that renders as a bounded, sanitized "Operator focus" section and is pinned by the digest (GATE-EXEC-OPERATOR-FOCUS).
A zero-thread --threads-file emission requires an --operator-focus-file with a round.
A thread of a finding that waits for a human spec decision is left out of a --threads-file source; a source with only such threads (and no operator focus round), or an operator focus item that names such a finding, refuses with human_decision_pending.
An item decision picks among remedies its act item offers; only a defer or reject: decision closes the item. A draft_gate or pre_approval_gate act list past the cap needs a decision per act-item fingerprint or it refuses round_cap_reached (GATE-EXEC-CAP-BRAKES), and a posted blocked verdict whose causes hold no findings entry refuses blocked_without_findings (GATE-COMMENT-BLOCKED-BY), except a --ci-file order that also carries --act-list-file and is blocked by ci alone; items need an
--act-list-file source (bound by fingerprint); a --threads-file source takes only a round; an item whose fingerprint is a thread id of that file (its threads or declinedThreadIds) is dropped, and any other item refuses. A closed fingerprint item that the act list lacks is dropped, and every other unknown fingerprint refuses and writes nothing.
It accepts no other brief, payload or summary input.
Exit codes: 0 emitted, 1 refused (missing or conflicting source or authority), 2 usage/IO error, 3 comment trust config refused (stderr JSON with a state field).`;

// ref = fixer:<owner/repo>#<pr>:<headSha>:<executionIdentity>; executionIdentity = f<emit ms>-<8 hex>.
const FIXER_REF_RE = /^fixer:([^/\s#]+\/[^/\s#]+)#(\d+):([0-9a-f]{40}|[0-9a-f]{64}):(f(\d+)-[0-9a-f]{8})$/;
const FIXER_PHASES = ["full"];
const PLAN_FILE = "fixer-emit-plan.json";
// The keyed template section each source selects (ADR 2482); a completion-only order selects `mode:completion-only`.
const FIXER_MODES = { "act-list": "gate-fix", threads: "gate-fix", "ci-failure": "ci-failure", "review-body": "review-body" };
// Pinned fixer contracts: the work order digest changes when one changes.
export const FIXER_CONTRACTS = ["agents/fixer.agent.md", "skills/docs/gate-fixer-contract.md", "skills/docs/validation-policy.md", "skills/docs/copilot-loop-operations.md"];
const PACKAGE_ROOT = new URL("../../", import.meta.url);

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const sortKeys = (value: any): any => (Array.isArray(value) ? value.map(sortKeys)
  : value !== null && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
    : value);
/** Exact-content digest of parsed JSON (key order only is normalized). */
const jsonContentDigest = (value: unknown) => sha256(JSON.stringify(sortKeys(value)));

export function buildFixerDir({ repo, pr, tmpRoot }: { repo: string; pr: string | number; tmpRoot: string }) {
  if (!/^[1-9]\d*$/.test(String(pr))) throw new Error(`--pr ${JSON.stringify(pr)} is not a positive integer`);
  return path.join(tmpRoot, "gate-fixer", repoSlugFor(repo), `pr-${pr}`);
}

// emitFixerWorkOrder renders the message for the target harness before it rethrows.
async function readSource(kind: string, filePath: string, capture: Capture, recovery?: string) {
  const bytes = await capture.read(filePath);
  if (bytes === null) throw new Refusal(`required fixer source ${kind} is missing or unreadable: ${filePath}`, undefined, recovery);
  let parsed;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch {
    throw new Refusal(`required fixer source ${kind} is not JSON: ${filePath}`, undefined, recovery);
  }
  return { read: { kind, path: filePath, sha256: sha256(bytes), bytes: bytes.length, required: true, before: "edit" }, parsed };
}

// GitHub answers, plans and work orders are parsed JSON; each field is checked where it is read.
type Json = any;
type Capture = Awaited<ReturnType<typeof beginFixerEmission>>;
type Source = Awaited<ReturnType<typeof readSource>>;
type Runtime = { env: NodeJS.ProcessEnv; ghCommand: string; runChild?: NonNullable<Parameters<typeof isCommitContainedByHead>[1]>["runChild"] };
interface EmitArgs {
  repo: string; pr: string; headSha: string; phase: string;
  actListFile?: string; gate?: string; threadsFile?: string; reviewId?: string; ciFile?: string;
  completionOnly?: boolean; operatorFocusFile?: string; cwd?: string; tmpRoot?: string;
  fetchPr?: typeof defaultFetchPr; fetchVerdictMarkers?: typeof defaultFetchVerdictMarkers; fetchReview?: typeof defaultFetchReview;
  executionIdentity?: string; env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: Runtime["runChild"];
  reclaimStaleLock?: boolean; harness?: string;
}
interface FixerPlan {
  workOrderRef: string; workOrderDigest: string; executionIdentity: string; dispatchPrompt: string; planPath: string; joinRef: string;
  workOrder: Json; fixerModel: string | null; staleLockReclaimed?: unknown; prBodyItems?: unknown[];
  [key: string]: unknown;
}

const defaultFetchPr = ({ repo, pr }: Json): Promise<Json> => readPrBranchFacts({ repo, pr });

// The posted verdict markers at `headSha`, keyed by gate: submitted reviews only (GATE-EXEC-POST-BEFORE-FIX); the head filter is summarizeGateReviewCommentMarkers's own.
export async function defaultFetchVerdictMarkers({ repo, pr, headSha, runtime, readReviews }: Json) {
  // `readReviews` is the emitter's once-per-run reviews read (issue 3460 AC3); flattening an already flat list is a no-op.
  const raw = flattenPaginatedSlurp(readReviews ? await readReviews() : await listRestPrReviews({ repo, pr }, runtime));
  // A forged marker from an untrusted account must not block the fixer (GATE-REVIEW-COMMENT-TRUST); the trust inputs live on the raw review, not the normalized one.
  const isTrusted = await resolveTrustedEvidencePredicate(raw, runtime);
  return summarizeGateReviewCommentMarkers(normalizePrReviewsPayload(raw.filter(isTrusted)), { headSha });
}

/** The PR's REST reviews (with node_id, user, author_association, commit_id). Injectable as `fetchReview`. */
const defaultFetchReview = ({ repo, pr, runtime }: Json): Promise<Json> => listRestPrReviews({ repo, pr }, runtime);

/**
 * The review-body source: the one review `reviewId` (a node id), checked for state, body, author trust and head binding.
 * Returns the snapshot the work order pins. Throws Refusal; the remedy is in each message.
 */
const isBotType = (user: Json) => String(user?.type ?? "").toLowerCase() === "bot";

async function loadReviewBodySnapshot({ repo, pr, reviewId, headSha, fetchReview, runtime }: { repo: string; pr: string; reviewId: string; headSha: string; fetchReview: typeof defaultFetchReview; runtime: Runtime }) {
  const reviews = await fetchReview({ repo, pr, runtime });
  if (!Array.isArray(reviews)) throw new Refusal(`the review list of ${repo}#${pr} is not an array; re-run, or pass the feedback as --threads-file`);
  const review = reviews.find((r) => r?.node_id === reviewId);
  const where = `${repo}#${pr}`;
  if (!review) throw new Refusal(`no review of ${where} has node id ${reviewId}; pass the review node id that scripts/github/view-pr.mjs --json reviews reports, or use --threads-file for inline threads`);
  if (!["CHANGES_REQUESTED", "COMMENTED"].includes(review.state)) throw new Refusal(`review ${reviewId} has state ${review.state}; only a CHANGES_REQUESTED or COMMENTED review carries feedback to fix; pass the node id of a CHANGES_REQUESTED or COMMENTED review, or use --threads-file`);
  const body = typeof review.body === "string" ? review.body : "";
  if (body.trim() === "") throw new Refusal(`review ${reviewId} has an empty body; feedback in inline threads goes through --threads-file`);
  const login = review.user?.login ?? "";
  if (isBotType(review.user) && isSanctionedCopilotReviewerLogin(login) && isTrustedRestComment(review, { allowCopilot: true })) {
    const latest = resolveLatestCopilotReview({ reviews: reviews.filter((r) => isBotType(r?.user)).map((r) => ({ id: r.node_id, author: { login: r.user?.login }, state: r.state, body: r.body, commit_id: r.commit_id, submitted_at: r.submitted_at })) });
    if (latest.ambiguousBlockingTie || latest.review?.id !== reviewId) throw new Refusal(`review ${reviewId} is not the latest Copilot review of ${where}${latest.review ? ` (latest: ${latest.review.id})` : ""}; a Copilot body on an earlier review is stale, so re-review the head and pass the new node id, or use --threads-file`);
    if (review.commit_id !== headSha) throw new Refusal(`Copilot review ${reviewId} is on ${review.commit_id}, not the PR head ${headSha}; a Copilot body on an older head is stale, re-review the head and pass the new node id, or use --threads-file`);
  } else {
    if (isBotType(review.user) || /\[bot\]$/i.test(login)) throw new Refusal(`review ${reviewId} is by the bot ${login}; only a trusted human or the Copilot reviewer is a fixer source; pass a review by one of them, or use --threads-file`);
    if (login === "" || !isTrustedAssociation(review.author_association)) throw new Refusal(`review ${reviewId} is by ${login || "an unknown author"} with association ${review.author_association}; only an OWNER, MEMBER or COLLABORATOR review is a fixer source; pass such a review's node id, or use --threads-file`);
    if (typeof review.commit_id !== "string") throw new Refusal(`review ${reviewId} has no commit_id; re-review the head and pass the new node id, or use --threads-file`);
    const contained = await isCommitContainedByHead({ repo, commitSha: review.commit_id, headSha }, runtime);
    if (!contained.contained) throw new Refusal(`review ${reviewId} is on commit ${review.commit_id}, which the PR head ${headSha} does not contain: ${contained.reason}; re-review the head and pass the new node id, or use --threads-file`);
  }
  return { repo, pr: Number(pr), reviewId, state: review.state, commitId: review.commit_id, author: login, authorAssociation: review.author_association ?? null, submittedAt: review.submitted_at ?? null, body, bodySha256: sha256(Buffer.from(body, "utf8")) };
}

// Branch names git already accepted: a rejected name is never added, so it throws on every render.
const acceptedBranches = new Set();

// The context prints the branch inside its JSON: a name git rejects could carry a code fence, so it never renders.
function assertBranchName(branch: string) {
  if (acceptedBranches.has(branch)) return;
  if (spawnSync("git", ["check-ref-format", "--branch", branch], { timeout: 10_000 }).status !== 0) throw new Error(`refusing to render a branch name git rejects: ${JSON.stringify(branch)}`);
  acceptedBranches.add(branch);
}

// The context renders only its own fields; the procedure of every mode lives in the role template (ADR 2482).
export function renderWorkOrder(workOrder: Json, executionIdentity: string) {
  assertBranchName(workOrder.mutationAuthority.branch);
  return `# Fixer ${workOrder.operation === "complete" ? "delivery-only " : ""}work order (ADR 0106)

${renderTemplatePullRead(workOrder.roleTemplate, executionIdentity)}${renderOperatorFocusSection(workOrder.operatorFocus)}## Required reads

${workOrder.requiredReads.map((read: Json) => renderRequiredReadLine(read, "/")).join("\n")}

## Work order

\`\`\`json
${JSON.stringify(workOrder, null, 2)}
\`\`\`
`;
}

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnvNoDirOverrides(), timeout: 10000, maxBuffer: 1024 * 1024 }).trim();

// The mutation worktree is the one checkout of the PR branch, on `head`, with a clean tree.
function assertBranchHeadClean(cwd: string, branch: string, head: string) {
  const entries = listWorktreeEntries(cwd, { timeout: 10000, maxBuffer: 1024 * 1024 }).filter((entry) => entry.branch === `refs/heads/${branch}`);
  // The length check runs first, and every listed entry has a path.
  if (entries.length !== 1 || !path.isAbsolute(entries[0]!.path!) || entries[0].path !== resolveRepoRoot(cwd)
    || gitIn(cwd, "symbolic-ref", "HEAD") !== `refs/heads/${branch}` || gitIn(cwd, "rev-parse", "HEAD") !== head
    || gitIn(cwd, "rev-parse", `refs/heads/${branch}`) !== head || gitIn(cwd, "status", "--porcelain")) throw new Refusal("candidate branch, HEAD or clean committed authority changed");
}

// The kind of the first pinned required read that is missing or differs from its pinned bytes, else null.
async function driftedRequiredRead(order: Json, readBytes: (file: string) => Promise<Buffer | null>) {
  for (const entry of order.requiredReads ?? []) {
    const bytes = await readBytes(entry.path);
    if (entry.required !== true || !bytes || sha256(bytes) !== entry.sha256 || bytes.length !== entry.bytes) return entry.kind;
  }
  return null;
}

/**
 * Issue 2787 C14: re-enter an incomplete full plan for delivery only. The plan, its pull receipt, its pinned reads, the source
 * bytes, the branch and the tree are authenticated first; any drift refuses before the first write. The emitter pushes nothing:
 * the complete order pins the authenticated candidate SHA (`candidateHead`) and its step 1 pushes exactly that commit.
 */
async function emitCompletionOnly({ capture, planPath, originalBytes, dir, tmpRoot, cwd, repo, pr, headSha, sourceKind, source, gate, prState, executionIdentity, config, harness }: {
  capture: Capture; planPath: string; originalBytes: Buffer | null; dir: string; tmpRoot: string; cwd: string; repo: string; pr: string; headSha: string;
  sourceKind: string; source: Source; gate?: string; prState: Json; executionIdentity: string; config: Json; harness?: string;
}) {
  const refuse: (reason: string) => never = (reason) => { throw new Refusal(`--completion-only refused: ${reason}`); };
  if (!originalBytes) refuse("no fixer plan exists for this PR");
  // JSON.parse converts the Buffer; `refuse` threw for a missing plan.
  const original = JSON.parse(originalBytes as unknown as string), prior = original.workOrder;
  if (prior?.role !== "fixer" || prior.phase !== "full" || prior.source !== sourceKind || prior.target?.repo !== repo || prior.target.pr !== Number(pr)
    || sourceKind === "act-list" && prior.gate !== gate) refuse(`the plan on disk is not a full ${sourceKind} plan for this PR${sourceKind === "act-list" ? " and gate" : ""}`);
  if (prior.mutationAuthority?.branch !== prState.headRefName) refuse(`PR branch ${prState.headRefName} differs from the plan's branch ${prior.mutationAuthority?.branch}`);
  if (String(prState.headRefOid ?? "").toLowerCase() !== headSha) refuse(`PR head is ${prState.headRefOid}, not --head-sha ${headSha}`);
  // The candidate is the committed local HEAD: pushed (the PR head) or not yet pushed (the PR head is still the plan head).
  const candidate = gitIn(cwd, "rev-parse", "HEAD");
  assertBranchHeadClean(cwd, prState.headRefName, candidate); // First, so a wrong cwd refuses with the worktree refusal and never names another checkout's HEAD.
  if (![prior.headSha, candidate].includes(headSha)) refuse(`PR head ${headSha} is neither the plan head ${prior.headSha} nor the local HEAD ${candidate}; run a full gate round`);
  const receiptTmpRoot = resolveGateArtifactTmpRoot(cwd);
  const read = async (file: string) => { const bytes = await capture.read(file); if (!bytes) throw Object.assign(new Error(`missing ${file}`), { code: "ENOENT" }); return bytes; };
  const baselines = [prior.headSha];
  // A second re-entry completes the same root execution as the first, so the root identity propagates.
  const root = original.workOrder?.completesExecution ?? { executionIdentity: original.executionIdentity, heads: baselines };
  if (prior.source === "act-list" || prior.gate) {
    for (const root of new Set([path.resolve(tmpRoot), receiptTmpRoot, path.join(resolveRepoRoot(cwd), "tmp")])) {
      if (findRetirementAfter(root, prior.gate, baselines.at(-1), emittedAt(original.executionIdentity))) refuse("the plan's reviewed source round was retired");
    }
  }
  const drifted = await driftedRequiredRead(prior, (file: string) => capture.read(file));
  if (drifted) refuse(`required read ${drifted} differs from the plan`);
  if (original.workOrder?.completesExecution) {
    const unpulled = await verifyPulledResult({ resultPath: prior.outputRefs?.[0], receiptTmpRoot, role: "fixer", workOrderRef: original.workOrderRef, workOrderDigest: original.workOrderDigest, executionIdentity: original.executionIdentity });
    if (unpulled.reason === "receipt_missing") refuse(`the completion order ${original.workOrderRef} was emitted and never pulled; pull ${original.workOrderRef} and run its steps instead`);
  }
  // A plan emitted before template pinning has no template receipt; a plan that pins one needs it.
  const requireTemplate = prior.roleTemplate !== undefined;
  try { await authenticateOriginalPlan({ plan: original, canonical: planPath, emissionTmpRoot: path.resolve(tmpRoot), receiptTmpRoot, requireReceipt: true, requireTemplate, read }); }
  catch (error: any) { throw new Refusal(`--completion-only refused: the plan or its pull receipt does not authenticate (${error.message})`, error.refusal, error.recovery); }
  if (prior.outputRefs?.length !== 1 || prior.outputRefs[0] !== path.join(dir, original.executionIdentity, "fixer-disposition.json")) refuse("the plan's output is not execution-derived");
  const pulled = await verifyPulledResult({ resultPath: prior.outputRefs[0], receiptTmpRoot, role: "fixer", workOrderRef: original.workOrderRef, workOrderDigest: original.workOrderDigest, executionIdentity: original.executionIdentity, requireTemplate });
  if (pulled.ok) refuse(`the report ${prior.outputRefs[0]} exists and postdates the pull; join it with dev-loops gate wait-for-units --artifact ${shellQuote(prior.outputRefs[0])} --after ${shellQuote(planPath)} instead`);
  // `!`: a failed verification carries its reason.
  if (!["result_missing", "result_predates_pull"].includes(pulled.reason!)) refuse(`the plan's pull receipt is not valid (${pulled.reason})`);
  const pinned = prior.requiredReads.filter((entry: Json) => entry.kind === sourceKind);
  if (pinned.length !== 1 || pinned[0].sha256 !== source.read.sha256) refuse(`the ${sourceKind} source differs from the plan's pinned read${pinned.length === 1 && sourceKind !== "ci-failure" ? `; pass the plan's pinned ${sourceKind} copy ${pinned[0].path} as --${sourceKind}-file` : ""}`);
  assertBranchHeadClean(cwd, prState.headRefName, candidate);
  try { gitIn(cwd, "merge-base", "--is-ancestor", prior.headSha, candidate); } catch { refuse(`the local HEAD ${candidate} is not a descendant of the plan head ${prior.headSha}; run a full gate round`); }
  const roleTemplate = await pinRoleTemplate({ role: "fixer", tmpRoot, keys: ["mode:completion-only", ...harnessKeys(harness)], config });
  const workOrder = { ...prior, roleTemplate, operation: "complete", completesExecution: root, headSha, candidateHead: candidate, executionRules: { contract: fileURLToPath(new URL("agents/fixer.agent.md", PACKAGE_ROOT)), phase: prior.phase },mutationAuthority: { ...prior.mutationAuthority, allowedPaths: [] }, outputRefs: [path.join(dir, executionIdentity, "fixer-disposition.json")],
    requiredReads: prior.requiredReads.map((read: Json) => ({ ...read, before: "push" })), suggestedReads: [], planPath, prBodyFingerprints: undefined,
    contracts: await Promise.all(FIXER_CONTRACTS.map(async (rel) => ({ path: rel, digest: sha256(await readFile(new URL(rel, PACKAGE_ROOT))) }))) };
  delete workOrder.angleSelection;
  const invalid = completeAdmissionError(workOrder);
  if (invalid) refuse(invalid);
  assertContextReads("fixer", workOrder, resolveRepoRoot(cwd));
  const identityTriple = { workOrderRef: `fixer:${repo}#${pr}:${headSha}:${executionIdentity}`, workOrderDigest: workOrderDigest(workOrder), executionIdentity };
  const text = renderWorkOrder(workOrder, executionIdentity);
  await capture.preserve(planPath, path.resolve(tmpRoot), receiptTmpRoot);
  const promptPath = path.join(dir, "work-orders", `${executionIdentity}.md`);
  await capture.write(promptPath, text);
  const dispatchPrompt = await publishExecution({ tmpRoot, identity: identityTriple });
  const plan = { ...identityTriple, materializationHash: materializationHash(text), promptPath, dispatchPrompt, workOrder };
  const tempPath = `${planPath}.tmp-${executionIdentity}`;
  await capture.write(tempPath, `${JSON.stringify(plan, null, 2)}\n`);
  await capture.recheck();
  assertBranchHeadClean(cwd, prState.headRefName, candidate);
  await rename(tempPath, planPath);
  return { ...plan, planPath, joinRef: workOrder.outputRefs[0] };
}

/**
 * Emit one fixer work order. Returns the plan record written beside it. Throws
 * Refusal on a missing or conflicting source or authority. `executionIdentity`
 * and `fetchPr` are injectable for tests.
 */
export async function emitFixerWorkOrder({ harness, ...args }: EmitArgs) {
  // The text follows the target --harness; without one it follows the emitting process env.
  const renderEnv = harness === undefined ? process.env : { CLAUDECODE: harness === "claude" ? "1" : undefined };
  try {
    return await emitPlan({ ...args, harness, renderEnv });
  } catch (error: any) {
    if (error instanceof Refusal || error instanceof WorkOrderRefusal) error.message = renderCliText(error.message, { env: renderEnv });
    throw error;
  }
}

/**
 * Issue 3437, GATE-EXEC-ROUND-CAP: the one decision for a cap-round head with no findings ledger. It returns undefined when the head is the round being posted (no cap round closed,
 * no unreadable prior ledger, no blocked verdict posted, one artifact root), else the refusal suffix. Every unreadable input fails closed.
 */
export async function missingCapLedgerRefusal({ repo, pr, gate, headSha, tmpRoot, repoRoot, probeVerdict }: { repo: string; pr: string; gate: string; headSha: string; tmpRoot: string; repoRoot: string; probeVerdict: () => Promise<Record<string, { verdict?: string | null } | null>> }) {
  // resolveCapRound reads the main-anchored root: a different --tmp-root would split the cap-round decision from the ledger it guards.
  if (path.resolve(repoRoot, tmpRoot) !== path.resolve(repoRoot, resolveGateArtifactTmpRoot(repoRoot))) return " under an explicit --tmp-root that differs from the main-anchored root, which the cap-round decision reads";
  let failClosed = false, unreadable = 0;
  const capClosed = await resolveCapRound({ repo, pr, headSha }, { repoRoot, onFailClosed: () => { failClosed = true; } });
  await readClosedPriorRoundLogs({ repo, pr, gate, headSha, tmpRoot }, { repoRoot, onUnreadable: () => { unreadable += 1; } });
  if (failClosed || unreadable > 0) return " or a prior ledger is unreadable";
  // A posted blocked verdict has its ledger, so ledger-only blockers still apply; a failed probe cannot rule it out.
  let blockedPosted;
  try { blockedPosted = (await probeVerdict())?.[gate]?.verdict === "blocked"; } catch { return " or the blocked-verdict probe failed"; }
  return capClosed || blockedPosted ? "" : undefined;
}

async function emitPlan({
  repo, pr, headSha, phase, actListFile, gate, threadsFile, reviewId, ciFile, completionOnly = false, operatorFocusFile, cwd = process.cwd(), tmpRoot,
  fetchPr = defaultFetchPr, fetchVerdictMarkers = defaultFetchVerdictMarkers, fetchReview = defaultFetchReview, executionIdentity = `f${Date.now()}-${randomBytes(4).toString("hex")}`,
  env = process.env, ghCommand = "gh", runChild, renderEnv, reclaimStaleLock = false, harness,
}: EmitArgs & { renderEnv: NodeJS.ProcessEnv }): Promise<FixerPlan> {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) throw new Refusal(`--head-sha must be a full 40- or 64-char lowercase SHA, got ${headSha}`);
  if (!FIXER_PHASES.includes(phase)) throw new Refusal(`--phase must be one of ${FIXER_PHASES.join(", ")}, got ${phase}`);
  if (reviewId === "") throw new Refusal("--review-id must be a review node id, got an empty value; pass the id that scripts/github/view-pr.mjs --json reviews reports");
  if (reviewId !== undefined && !REVIEW_NODE_ID_PATTERN.test(reviewId)) throw new Refusal(`--review-id ${reviewId} is not a review node id (PRR_...); pass the id that scripts/github/view-pr.mjs --json reviews reports`);
  // A --ci-file source may carry the act list of a round whose verdict post was refused for red CI (the act list then rides as a second read).
  if ([ciFile ? undefined : actListFile, threadsFile, reviewId, ciFile].filter(Boolean).length !== 1) throw new Refusal("pass exactly one of --act-list-file, --threads-file, --review-id and --ci-file (--act-list-file may accompany --ci-file)", "ambiguous_source", "Pass one source flag; to fix an unposted act list together with red CI, pass --ci-file <wait-pr-checks JSON> --act-list-file <judge-pass --out> --gate <gate>.");
  if (completionOnly && (reviewId || operatorFocusFile)) throw new Refusal("--completion-only takes --phase full and one --act-list-file, --threads-file or --ci-file source, with no --review-id or --operator-focus-file: the incomplete plan pins them");
  if (completionOnly && ciFile && actListFile) throw new Refusal("--completion-only --ci-file takes no --act-list-file or --gate: the incomplete plan pins the act-list rider and its gate", undefined,
    `dev-loops-run scripts/loop/emit-fixer-work-order.mjs --harness ${harness} --repo ${shellQuote(repo)} --pr ${shellQuote(pr)} --head-sha ${headSha} --phase full --completion-only --ci-file ${shellQuote(ciFile)}${tmpRoot ? ` --tmp-root ${shellQuote(tmpRoot)}` : ""}`);
  // `!`: includes() is false for a missing gate, so that call refuses.
  if (actListFile && !GATE_NAMES.includes(gate!)) throw new Refusal(`--act-list-file needs --gate ${GATE_NAMES.join("|")}, got ${gate}`);
  if (!actListFile && gate) throw new Refusal("--gate applies only to an --act-list-file source");
  const ciActFile = ciFile ? actListFile : undefined;
  if (ciActFile) actListFile = undefined;
  tmpRoot ??= resolveGateArtifactTmpRoot(cwd);
  const dir = path.resolve(buildFixerDir({ repo, pr, tmpRoot }));
  const abs = (p: string) => path.resolve(cwd, p);
  const asRefusal = (error: any): never => { throw error.refusal ? new Refusal(error.message, error.refusal, error.recovery) : error; };
  const capture = await beginFixerEmission(dir, { executionIdentity, reclaimStaleLock, env }).catch(asRefusal);
  const reclaimed = capture.staleLockReclaimed ? { staleLockReclaimed: capture.staleLockReclaimed } : {};
  // The two baseRefName reads share one gh read; the mutation-authority read below stays live.
  const prViewMemo = new Map();
  // One PR reviews read per run: the cap-round checks and the default verdict-marker read share it.
  let reviewsMemo: Promise<Json> | undefined;
  const readReviewsOnce = () => (reviewsMemo ??= fetchReview({ repo, pr, runtime: { env, ghCommand, runChild } }));
  if (fetchVerdictMarkers === defaultFetchVerdictMarkers) { const base = fetchVerdictMarkers; fetchVerdictMarkers = (a: Json) => base({ ...a, readReviews: readReviewsOnce }); }
  const memoFetchBase = () => readPrViewOnce({ repo, pr, fields: "headRefName,headRefOid,baseRefName" }, prViewMemo, () => fetchPr({ repo, pr }));
  try {
  const planPath = path.join(dir, PLAN_FILE);
  const originalBytes = await capture.read(planPath);
  // The config is read before the first write so an invalid one refuses with nothing written; the model rides the completion early return too.
  const loaded = await loadDevLoopConfig({ repoRoot: resolveRepoRoot(cwd) });
  const failure = configLoadFailure(loaded);
  if (failure) throw new Refusal(`dev-loops config is invalid; fix it before emitting: ${failure.errors.join("; ")}`);
  const { config } = loaded;
  if (completionOnly) {
    // Every drift check runs before the first write, including the preserve step (issue 2787 C14).
    // `threadsFile!` below: one source flag is set, so the threads file exists when the other two do not.
    const sourceKind = ciFile ? "ci-failure" : actListFile ? "act-list" : "threads";
    const completion = await emitCompletionOnly({ capture, planPath, originalBytes, dir, tmpRoot, cwd, repo, pr, headSha, sourceKind, gate,
      source: await readSource(sourceKind, abs(ciFile ?? actListFile ?? threadsFile!), capture), prState: await fetchPr({ repo, pr }), executionIdentity, config, harness });
    return { ...completion, ...reclaimed, fixerModel: resolveRoleModel(config, { role: "fixer", harness: harness === "pi" ? "pi" : "claude" }) };
  }
  await capture.preserve(planPath, path.resolve(tmpRoot), resolveGateArtifactTmpRoot(cwd)).catch(asRefusal);

  // The review-body source is built below, once the live PR head is known.
  let source: Source | null = actListFile ? await readSource("act-list", abs(actListFile), capture) : threadsFile ? await readSource("threads", abs(threadsFile), capture) : ciFile ? await readSource("ci-failure", abs(ciFile), capture) : null;
  let actListCopy;
  if (actListFile) {
    // Pin the emitter's own copy so a later judge-pass --out overwrite of the caller's file cannot break the byte check (issue 2787 C15).
    actListCopy = path.join(dir, executionIdentity, "act-list.json");
    // An act-list file yields a source, and readSource read its bytes above.
    await capture.write(actListCopy, (await capture.read(source!.read.path))!);
    source = { ...source!, read: { ...source!.read, path: actListCopy } };
  }
  const { guardFile, guardParsed, actSeverities, lowNitOnly, ciActRead, ciActParsed } = await admitFixerSources({ ciFile, ciActFile, actListFile, gate, headSha, operatorFocusFile, sourceParsed: source?.parsed }, {
    checkSmokeOnlyRerun: async ({ ci, next }: { ci: Json; next: string }) => {
    // A smoke-only red head is re-run, never fixed, when GitHub's live annotations show every failed job timed out (issue 3251).
    // A run at the re-run cap, or a failed live read, keeps the fixer route so the loop never dead-ends.
    if (isSmokeOnly(ci.failedChecks)) {
      const runtime = { env, ghCommand, runChild };
      const headRun = await findHeadCiRun({ repo, headSha }, runtime).catch(() => null);
      // A re-run already started (or the run is otherwise unsettled): emit nothing until CI settles, as the re-run script's run_in_progress refusal does.
      if (headRun && headRun.status !== "completed") throw new Refusal(`CI run ${headRun.databaseId} attempt ${headRun.attempt} is ${headRun.status}, not completed; run scripts/github/rerun-failed-ci.mjs --repo ${repo} --pr ${pr} --head-sha ${headSha}, which waits for the runs to complete (wait-pr-checks.mjs returns at once on a red head), then emit again`, undefined, rerunCommand({ repo, pr, headSha }));
      // A completed green run makes the red ci file stale: a fixer order would fix a head that has nothing to fix.
      if (headRun && isGreenRun(headRun)) throw new Refusal(`CI run ${headRun.databaseId} completed green, so ci file ${ciFile} is stale; ${next}`, undefined, `dev-loops-run scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr}`);
      // One jobs read serves the stale check and the timeout test; a failed read keeps the fixer route.
      const causes = headRun ? await failedCauseJobs({ repo, runId: headRun.databaseId }, runtime).catch(() => null) : null;
      // The candidate may be another workflow's red run while the CI run is green: when none of its failed jobs is a ci-file check or a smoke job, the ci file is stale.
      const ciNames = new Set([...ci.failedChecks.map((check: Json) => check?.name), ...SMOKE_JOB_NAMES]);
      if (causes?.length && !causes.some((job) => ciNames.has(job.name))) throw new Refusal(`CI run ${headRun?.databaseId} has no failed job named in ci file ${ciFile}, so the file is stale; ${next}`, undefined, `dev-loops-run scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr}`);
      const run = headRun && causes && isRerunnableAttempt(headRun.attempt) && await isSmokeTimeoutOnlyRun({ repo, runId: headRun.databaseId, causes }, runtime).catch(() => false) ? headRun : null;
      if (run) throw new Refusal(`every failed job of CI run ${run.databaseId} attempt ${run.attempt} is a timed-out smoke job: a hang, not a code defect, so emit no fixer; run scripts/github/rerun-failed-ci.mjs --repo ${repo} --pr ${pr} --head-sha ${headSha} --run-id ${run.databaseId}, then wait for CI again`, undefined, rerunCommand({ repo, pr, headSha }, run.databaseId));
    }
    },
    readCiActList: () => readSource("act-list", abs(ciActFile!), capture, CI_ACT_RETRY), // read only when an act list rides the CI source
    // Pin the emitter's own copy, as the plain act-list source does.
    pinCiActList: async (act: Source) => {
      const copyPath = path.join(dir, executionIdentity, "act-list.json");
      await capture.write(copyPath, (await capture.read(act.read.path))!); // readSource read these bytes
      return { ...act.read, path: copyPath };
    },
  });
  // Fixer-emit carry seam (issue 2752 slice 4, ADR 0282): the origin head is the head of the latest closed earlier ledger. It is returned only when the gate's
  // verdict is posted there and every PR blob is unchanged at the PR head (nothing recorded). Any failure returns null (fail closed).
  // `gate!` below: only an act list reaches these readers (`guardFile`), and an act list requires --gate.
  const verdictPosted = (m: Json) => Boolean(m?.[gate!]?.visible && m[gate!].contractComplete === true);
  let carryMemo;
  const ledgerPath = (head: string) => path.resolve(resolveRepoRoot(cwd), buildLogPath({ repo, pr, gate: gate!, headSha: head, tmpRoot: tmpRoot || resolveGateArtifactTmpRoot(resolveRepoRoot(cwd)) }));
  // A head with a ledger of its own (live, blocked, unreadable or retained) ran a round whose verdict is not the origin's: the seam carries nothing across it.
  const currentHeadLedgerExists = () => {
    const liveLedger = ledgerPath(headSha), retainedPrefix = `${path.basename(liveLedger, ".json")}.round-`;
    return existsSync(liveLedger) || readdirSync(path.dirname(liveLedger)).some((n) => n.startsWith(retainedPrefix) && /\.round-\d+\.json$/.test(n));
  };
  const carryOriginHead = () => carryMemo ??= (async () => {
    try {
      // The capture pins the live current-head ledger as absent, so a writer that creates it during the GitHub reads fails the publish recheck.
      await capture.read(ledgerPath(headSha));
      if (currentHeadLedgerExists()) return null;
      const closed = await readClosedPriorRoundLogs({ repo, pr, gate: gate!, headSha, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), includeRetainedCurrentHead: true, includeLiveCurrentHead: true, onUnreadable: () => { throw new Error("unreadable prior ledger"); } });
      if (closed.some((log) => String(log.headSha).trim().toLowerCase() === headSha)) return null;
      const originHead = closureFromHeadOf(closed);
      const baseRefName = (await memoFetchBase())?.baseRefName;
      const accepted = originHead !== headSha && typeof baseRefName === "string" && baseRefName !== ""
        && verdictPosted(await fetchVerdictMarkers({ repo, pr, headSha: originHead, gate, runtime: { env, ghCommand, runChild } }))
        && await fixerEmitCarryAccepts({ originHead, headSha, baseRef: `origin/${baseRefName}`, repoRoot: cwd });
      if (!accepted) return null;
      // Pin the origin ledger admitted here, and re-check current-head ledger absence after the pending reads (retained ledgers are not covered by the capture).
      await capture.read(ledgerPath(originHead));
      return currentHeadLedgerExists() ? null : originHead;
    } catch { return null; }
  })();
  // A ledgerless head that follows the latest closed round head by merges only (a conflicted merge included) reads the cap-round ledger and verdict at that head (the round countCapRounds drops).
  let baseMergeCapUsed = false; // the publish recheck below also covers a guardHead taken from this path
  const baseMergeCapHead = async () => {
    try {
      if (currentHeadLedgerExists()) return null;
      const from = closureFromHeadOf(await readClosedPriorRoundLogs({ repo, pr, gate: gate!, headSha, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), onUnreadable: () => { throw new Error("unreadable prior ledger"); } }));
      const baseRefName = (await memoFetchBase())?.baseRefName;
      if (!(from && from !== headSha && baseRefName && await isBaseMergeRound({ fromHead: from, head: headSha, mainRef: `origin/${baseRefName}`, repoRoot: cwd }))) return null;
      // Below the cap the carry seam stays the only acceptance path for a ledgerless merged head.
      const cap = resolveGateConfig(config, mapGateToConfigKey(gate)).maxReviewRounds;
      if (!(cap > 0 && await countCapRounds({ repo, pr, gate: gate!, headSha: from, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), prBase: baseRefName }) >= cap)) return null;
      await capture.read(ledgerPath(from)); // pin the cap-round ledger like the carry seam
      if (currentHeadLedgerExists()) return null; // re-check after the pending reads, as carryOriginHead does
      baseMergeCapUsed = true;
      return from;
    } catch { return null; }
  };
  // One read of the operator focus file for the scoped-round decision and the binding below: a shape error refuses here under GATE-EXEC-OPERATOR-FOCUS, never inside the swallowing cap-round catch.
  const operatorFocusRaw = await readOperatorFocusFile(operatorFocusFile ? abs(operatorFocusFile) : undefined);
  const fixerIo: Parameters<typeof decideFixerRoundAuthority>[1] & { readRoundLogs(): Promise<Json[]>; pinSourceCopy(name: string, pinned: { source: Source; parsed: Json }): Promise<Source> } = {
    ledgerPath, ledgerFileExists: existsSync, carryOriginHead, baseMergeCapHead,
    readVerdictMarkers: (head) => fetchVerdictMarkers({ repo, pr, headSha: head, gate, runtime: { env, ghCommand, runChild } }),
    readBaseRefName: async () => (await memoFetchBase())?.baseRefName,
    maxReviewRounds: () => resolveGateConfig(config, mapGateToConfigKey(gate)).maxReviewRounds,
    rawLedgerExists: (head) => existsSync(path.resolve(resolveRepoRoot(cwd), buildLogPath({ repo, pr, gate: gate!, headSha: head, tmpRoot }))),
    countCapRounds: async ({ head, readPrBase }) => countCapRounds({ repo, pr, gate: gate!, headSha: head, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), prBase: readPrBase ? await readPrBase() : undefined }),
    resolveDraftRoundCap: async ({ head, prBase, readPrBase }) => resolveDraftRoundCap({ repo, pr, gate: gate!, headSha: head, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), prBase: readPrBase ? await readPrBase() : prBase }),
    readClosedPriorRoundLogs: ({ onUnreadable }: { onUnreadable?: () => void }) => readClosedPriorRoundLogs({ repo, pr, gate: gate!, headSha, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), ...(onUnreadable ? { onUnreadable } : {}) }),
    isBaseOnlyMergeSince: ({ fromHead, baseRefName }) => isBaseOnlyMergeSince({ fromHead, head: headSha, mainRef: `origin/${baseRefName}`, repoRoot: cwd }),
    missingCapLedgerRefusal: async (probeHead) => await missingCapLedgerRefusal({ repo, pr, gate: gate!, headSha, tmpRoot, repoRoot: resolveRepoRoot(cwd), probeVerdict: () => fetchVerdictMarkers({ repo, pr, headSha: probeHead, gate, runtime: { env, ghCommand, runChild } }) }),
    readFindingsLedger: (ledgerFile, errorFactory) => readGateFindingsLedger(ledgerFile, { errorFactory }),
    // Every lifecycle round log of the PR; a pending thread stays open across heads and gates.
    readRoundLogs: async () => (await Promise.all(LIFECYCLE_GATES.map((g) => readClosedPriorRoundLogs({ repo, pr, gate: g, headSha, tmpRoot }, { repoRoot: resolveRepoRoot(cwd), includeRetainedCurrentHead: true, includeLiveCurrentHead: true })))).flat(),
    // An extended or filtered source is its own pinned copy: the required read names it.
    pinSourceCopy: async (name, { source: current, parsed }) => {
      const bytes = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`);
      const copyPath = path.join(dir, executionIdentity, name);
      await capture.write(copyPath, bytes);
      return { read: { ...current.read, path: copyPath, sha256: sha256(bytes), bytes: bytes.length }, parsed };
    },
  };
  const { capRoundHead } = await decideFixerRoundAuthority({ gate: gate!, headSha, guardFile, guardParsed, ciActFile, lowNitOnly, actSeverities, operatorFocusRaw }, fixerIo);
  const admitted = await admitFixerItems({ repo, pr, gate, actListFile, ciActFile, threadsFile, source, ciActParsed, guardFile, guardParsed, capRoundHead, operatorFocusRaw }, fixerIo);
  source = admitted.source;
  const { operatorFocus } = admitted;
  // Mutation authority comes from the PR itself, never from the caller.
  const prState = await fetchPr({ repo, pr });
  if (typeof prState?.headRefName !== "string" || !prState.headRefName) throw new Refusal(`PR ${repo}#${pr} reports no headRefName; mutation authority is missing`);
  if (String(prState.headRefOid ?? "").toLowerCase() !== headSha) throw new Refusal(`PR ${repo}#${pr} head is ${prState.headRefOid}, not --head-sha ${headSha}; conflicting authority, refresh and re-emit with --head-sha ${prState.headRefOid} (an act-list emit at the current PR head carries the origin verdict through the base-merge carry seam when no PR blob changed)`);
  if (reviewId) {
    const snapshot = await loadReviewBodySnapshot({ repo, pr, reviewId, headSha, fetchReview, runtime: { env, ghCommand, runChild } });
    const snapshotPath = path.join(dir, executionIdentity, "review-body.json"), bytes = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`);
    await capture.write(snapshotPath, bytes);
    source = { read: { kind: "review-body", path: snapshotPath, sha256: sha256(bytes), bytes: bytes.length, required: true, before: "edit" }, parsed: snapshot };
  }
  // GATE-EXEC-POST-BEFORE-FIX: an act list is fixed only after its round's verdict review is on the PR at this head.
  if (actListFile) {
    const upsert = `dev-loops gate upsert-verdict --repo ${repo} --pr ${pr} --head-sha ${capRoundHead} --gate ${gate} --findings-ledger <this round's findings ledger>`;
    let markers;
    try { markers = await fetchVerdictMarkers({ repo, pr, headSha: capRoundHead, gate, runtime: { env, ghCommand, runChild } }); } catch (error: any) {
      throw new Refusal(`verdict_not_posted: could not read the PR's posted verdicts (${error?.message ?? error}); post the ${gate} verdict review at ${capRoundHead} before fixing: ${upsert}`, "verdict_not_posted");
    }
    if (!verdictPosted(markers) && !(await carryOriginHead())) throw new Refusal(`verdict_not_posted: no ${gate} verdict review is posted on ${repo}#${pr} at ${capRoundHead}; post it before fixing (GATE-EXEC-POST-BEFORE-FIX): ${upsert}`, "verdict_not_posted", `${upsert}; when the post is refused for red current-head CI, run wait-pr-checks.mjs for the head, save its JSON, and emit with --ci-file <that file> --act-list-file ${actListFile} --gate ${gate} so the act items and the CI failure share one fixer order`);
  }

  const contracts = await Promise.all(FIXER_CONTRACTS.map(async (rel) => ({ path: rel, digest: sha256(await readFile(new URL(rel, PACKAGE_ROOT))) })));
  const outputRef = path.join(dir, executionIdentity, "fixer-disposition.json");
  // PR-body items of a mixed act list (the plain list, or the list that rides a ci-failure source, after any operator focus extension) belong to the coordinator.
  // An item the operator closed with a defer or reject: decision is not applied (GATE-EXEC-OPERATOR-FOCUS).
  const operatorClosed = closedFingerprints(operatorFocusRaw);
  // From here the source is set: each of the four source flags loads one, and exactly one flag was passed.
  const openActItems: Json[] = ((actListFile ? source!.parsed : ciActParsed) ?? []).filter((item: Json) => !operatorClosed.has(item.fingerprint));
  const prBodyItems = openActItems.filter(isDeltaBodyItem)
    .map(({ fingerprint, summary, authorizedRemediation }: Json) => ({ fingerprint, summary, ...(typeof authorizedRemediation === "string" && authorizedRemediation.trim() !== "" ? { authorizedRemediation } : {}) }));
  const prBodyFingerprints = prBodyItems.map((item) => item.fingerprint);
  const coordinatorOwned = new Set(prBodyFingerprints);
  const conflicting = openActItems.find((item) => coordinatorOwned.has(item.fingerprint) && !isDeltaBodyItem(item));
  if (conflicting) {
    const prerequisite = ciFile
      ? "Repair CI first. If blocked, ask the operator how to proceed. Discard the stale --ci-file."
      : "Ask the operator to confirm the posted verdict is superseded before retrying at the same head, then retire that round.";
    throw new Refusal(`Act fingerprint ${conflicting.fingerprint} names both a PR-body item and a fixer item. The fixer exclusion would skip both.`, "mixed_act_fingerprint_ownership", `${prerequisite} Once checks pass, recheck gate-coordination for the current head. Rebuild the review context with fresh evidence and rerun the gate review with distinct summaries. Emit a fresh judge work order, rerun the judge, then run judge-pass. Refresh the round's findings ledger and post the new verdict before retrying with the regenerated --act-list-file.`);
  }
  const repoRoot = resolveRepoRoot(cwd);
  const angleDiff = await readImplementationAngleDiff(config, { repoRoot, head: headSha, baseRefName: prState.baseRefName, evaluateSize: evaluatePrSizeBudget });
  const angleSelection = await resolveImplementationAngles(config, {
    diff: { nameStatusOutput: "" }, ...angleDiff,
    fullLabel: prState.labels?.some((label: Json) => (label?.name ?? label) === GATE_FULL_LABEL),
    seamInput: { repo, pr, headSha },
  }, repoRoot);
  const roleTemplate = await pinRoleTemplate({ role: "fixer", tmpRoot, keys: [`mode:${FIXER_MODES[source!.read.kind as keyof typeof FIXER_MODES]}`, ...harnessKeys(harness)], config, angleSelection }); // every source kind has a mode
  const workOrder = {
    role: "fixer",
    roleTemplate,
    angleSelection,
    target: { repo, pr: Number(pr) },
    operation: "fix",
    headSha,
    phase,
    source: source!.read.kind,
    gate: actListFile || ciActFile ? gate : undefined,
    ...(ciFile ? { failedChecks: source!.parsed.failedChecks.slice(0, 50).map((check: Json) => check.name.slice(0, 200)), ...(source!.parsed.failedChecks.length > 50 ? { failedChecksOmitted: source!.parsed.failedChecks.length - 50 } : {}) } : {}),
    ...(operatorFocus ? { operatorFocus, ...operatorFocusDigestEntry(operatorFocus) } : {}),
    configSha256: sha256(JSON.stringify(config ?? {})),
    authority: { sourceDigest: jsonContentDigest(source!.parsed), ...(reviewId ? { reviewId } : {}) },
    mutationAuthority: { repo, pr: Number(pr), branch: prState.headRefName, allowedPaths: ["."] },
    contracts,
    requiredReads: [source!.read, ...(ciActRead ? [ciActRead] : [])],
    suggestedReads: [],
    outputRefs: [outputRef],
    planPath,
    ...(prBodyFingerprints.length > 0 ? { prBodyFingerprints } : {}),
    executionRules: { contract: fileURLToPath(new URL("agents/fixer.agent.md", PACKAGE_ROOT)), phase },
  };
  assertContextReads("fixer", workOrder, repoRoot);
  const identityTriple = {
    workOrderRef: `fixer:${repo}#${pr}:${headSha}:${executionIdentity}`,
    workOrderDigest: workOrderDigest(workOrder),
    executionIdentity,
  };
  const text = renderWorkOrder(workOrder, executionIdentity);
  const promptPath = path.join(dir, "work-orders", `${executionIdentity}.md`);
  await capture.write(promptPath, text);
  const dispatchPrompt = await publishExecution({ tmpRoot, identity: identityTriple });
  const plan = { ...identityTriple, materializationHash: materializationHash(text), promptPath, dispatchPrompt, workOrder };
  // Atomic: a concurrent pull never reads a half-written plan. One plan per PR names the only current unit.
  const tempPath = `${planPath}.tmp-${executionIdentity}`;
  await capture.write(tempPath, `${JSON.stringify(plan, null, 2)}\n`);
  await capture.recheck();
  if ((baseMergeCapUsed || (carryMemo && await carryMemo)) && currentHeadLedgerExists()) throw new Refusal(`a gate round ledger appeared at ${headSha} while the work order was prepared; the carried verdict no longer authorizes a fixer, so re-run the emit`, "ledger_appeared");
  await rename(tempPath, planPath);
  // The coordinator's gate wait-for-units --artifact path: the fixer's join report (published last), else the hand-back itself.
  // fixerModel is returned, not persisted in the plan: the Claude or Pi dispatch `model` from the config validated above.
  return { ...plan, ...reclaimed, ...(prBodyItems.length > 0 ? { prBodyItems } : {}), planPath, joinRef: reviewId ? fixerReportPath(outputRef) : outputRef, fixerModel: resolveRoleModel(config, { role: "fixer", harness: harness === "pi" ? "pi" : "claude" }) };
  } finally { await capture.release(); }
}

/** `PR <n> @<sha7>` of a fixer plan, for the Claude dispatch description. */
const fixerUnit = ({ workOrder }: { workOrder: Json }) => `PR ${workOrder.target.pr} @${workOrder.headSha.slice(0, 7)}`;

/** The harness adapter payload for a fixer dispatch (the shared adapter table of the protocol); any other harness refuses (never legacy prose). */
export function buildFixerDispatchPayload({ harness, plan, cwd = process.cwd(), model = null }: { harness: string; plan: Json; cwd?: string; model?: string | null }) {
  return buildDispatchPayload({ role: "fixer", harness, prompt: plan.dispatchPrompt, cwd, executionIdentity: plan.executionIdentity, model, unit: fixerUnit(plan) });
}

/** Refuses a payload that is not exactly the harness adapter payload for the plan's pointer (same keys, same values). */
export function assertFixerDispatchPayload({ harness, payload, plan, tmpRoot, cwd = process.cwd(), model = null }: { harness: string; payload: Record<string, unknown> | null | undefined; plan: Json; tmpRoot: string; cwd?: string; model?: string | null }) {
  assertDispatchPayload({ role: "fixer", harness, payload, identity: plan, cwd, model, tmpRoot, unit: fixerUnit(plan) });
}

const emittedAt = (executionIdentity: string | undefined) => Number(/^f(\d+)-/.exec(executionIdentity ?? "")?.[1]) || 0;

function completeAdmissionError(order: Json) {
  const reads = Array.isArray(order.requiredReads) ? order.requiredReads : [];
  const ofKind = (kind: string): Json[] => reads.filter((read: Json) => read?.kind === kind);
  const required = (kind: string) => ofKind(kind).length === 1 && ofKind(kind)[0].required === true;
  const digest = (key: string) => /^[a-f0-9]{64}$/.test(order.authority?.[key] ?? "");
  const origin = order.completesExecution;
  if (typeof origin?.executionIdentity !== "string" || !Array.isArray(origin.heads) || !origin.heads.length) return "complete requires the authenticated completesExecution root";
  if (order.phase !== "full" || !Array.isArray(order.mutationAuthority?.allowedPaths) || order.mutationAuthority.allowedPaths.length) return "complete requires full phase and empty source selectors";
  if (typeof order.mutationAuthority.branch !== "string" || !order.mutationAuthority.branch.trim()
    || !Array.isArray(order.outputRefs) || order.outputRefs.length !== 1 || typeof order.outputRefs[0] !== "string"
    || typeof order.executionRules?.contract !== "string") return "complete requires branch, single output and execution rules";
  // A ci-failure order with `gate` carries its act-list rider as a second read.
  // Another source reads no entry, and the next line refuses it.
  const forbidden = ({ "act-list": ["threads"], threads: ["act-list"], "ci-failure": order.gate ? ["threads"] : ["threads", "act-list"] } as Record<string, string[]>)[order.source];
  if (!forbidden || !required(order.source) || forbidden.some((kind) => ofKind(kind).length)
    || (order.source === "ci-failure" && order.gate && !required("act-list")) || !digest("sourceDigest")) return "complete requires exactly one authenticated ACT, THREAD or CI source";
  if (!/^[0-9a-f]{40}$/.test(order.candidateHead ?? "")) return "complete requires the authenticated candidateHead";
  return null;
}

// Fixer adapter. The PR's one plan names the current unit; an older ref is superseded.
// A changed or vanished required read, a retired gate round (act-list source), or an
// authority branch that no longer contains the head makes the unit stale.
/** The emit plan path for a fixer ref under `tmpRoot`, or null when the ref is not a fixer ref. */
export function fixerPlanPath(ref: string, tmpRoot: string) {
  const match = FIXER_REF_RE.exec(ref);
  return match ? path.join(buildFixerDir({ repo: match[1], pr: match[2], tmpRoot }), PLAN_FILE) : null;
}

// One plan read: only an absent file is absent; invalid JSON is an integrity refusal, any other I/O error rethrows.
const readPlanFile = (planPath: string) => readJson(planPath).catch((err) => {
  if (!(err instanceof SyntaxError)) throw err;
  throw new WorkOrderRefusal("local_materialization_integrity_failure", `fixer emit plan ${planPath} is not valid JSON; re-emit the fixer work order, never hand-repair the plan`);
});

export async function locateFixerUnit({ ref, cwd, tmpRoots }: { ref: string; cwd: string; tmpRoots: string[] }) {
  const match = FIXER_REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, pr, headSha, executionIdentity] = match;
  try { buildFixerDir({ repo, pr, tmpRoot: "tmp" }); } catch { return null; }
  let own = null;
  let newest = null;
  for (const tmpRoot of tmpRoots) {
    const planPath = path.join(buildFixerDir({ repo, pr, tmpRoot }), PLAN_FILE);
    const plan = await readPlanFile(planPath);
    if (!plan) continue;
    if (!newest || emittedAt(plan.executionIdentity) > emittedAt(newest.executionIdentity)) newest = plan;
    if (plan.workOrderRef === ref) own ??= { plan, planPath };
  }
  if (!own) {
    return newest && emittedAt(executionIdentity) <= emittedAt(newest.executionIdentity)
      ? { stale: `fixer ref ${ref} was superseded by ${newest.workOrderRef}` } : null;
  }
  const { plan, planPath } = own;
  if (newest.workOrderRef !== ref) return { stale: `fixer ref ${ref} was superseded by ${newest.workOrderRef}` };
  const order = plan.workOrder ?? {};
  if (order.operation === "complete") {
    const error = completeAdmissionError(order);
    if (error) return { stale: error };
  }
  const changed = [];
  const bytesByRead = new Map();
  for (const read of order.requiredReads ?? []) {
    const bytes = await readFile(read.path).catch(() => null);
    bytesByRead.set(read, bytes);
    if (bytes === null || sha256(bytes) !== read.sha256) changed.push(read.kind);
  }
  if (order.operation === "complete") {
    try {
      const read = order.requiredReads.find((entry: Json) => entry.kind === order.source), bytes = bytesByRead.get(read);
      if (!bytes || sha256(bytes) !== read.sha256 || bytes.length !== read.bytes
        || jsonContentDigest(JSON.parse(bytes)) !== order.authority.sourceDigest) return { stale: `complete ${order.source} differs from its semantic or exact-byte authority` };
    } catch { return { stale: "complete source is unreadable or invalid JSON" }; }
  }
  let retired = null;
  if (order.source === "act-list" || (order.source === "ci-failure" && order.gate)) {
    for (const tmpRoot of tmpRoots) retired ??= await findRetirementAfter(tmpRoot, order.gate, headSha, emittedAt(executionIdentity));
  }
  const branch = order.mutationAuthority?.branch;
  let contained = false;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", headSha, `refs/heads/${branch}`], { cwd, stdio: "ignore", env: gitEnvNoDirOverrides() });
    contained = true;
  } catch { /* missing branch or head, or a reset/rewritten branch: stale authority */ }
  const stale = (changed.length > 0 && `required fixer source(s) ${changed.join(", ")} changed or vanished since emission; re-emit against current authority`)
    || (retired && `fixer execution ${executionIdentity} belongs to a ${order.gate} round at ${headSha} retired as ${retired}`)
    || (!contained && `authority branch ${branch} no longer contains head ${headSha}; refresh the PR state and re-emit`);
  // The integrity hash is recomputed from the order, never the plan's copied field (as the judge adapter does).
  let rendered = null;
  try { rendered = materializationHash(renderWorkOrder(order, executionIdentity)); } catch { /* malformed order: fails the integrity check */ }
  return {
    ...plan,
    materializationHash: rendered,
    materializationPath: plan.promptPath,
    subject: { repo, pr: Number(pr), headSha, branch, phase: order.phase, planPath },
    stale: stale || undefined,
  };
}

registerWorkOrderRole("fixer", {
  locate: locateFixerUnit,
  validate: (order) => {
    if (order.operation === "complete") return completeAdmissionError(order);
    const kinds = new Set((Array.isArray(order.requiredReads) ? order.requiredReads : []).map((read: Json) => read?.kind));
    return !kinds.has("act-list") && !kinds.has("threads") && !kinds.has("review-body") && !kinds.has("ci-failure") ? "fixer work order has no act-list, threads, review-body or ci-failure required read"
      : typeof order.mutationAuthority?.branch !== "string" ? "fixer work order names no mutation authority branch"
        : !Array.isArray(order.mutationAuthority.allowedPaths) || order.mutationAuthority.allowedPaths.length === 0 ? "fixer work order names no allowed paths"
          : !Array.isArray(order.outputRefs) || order.outputRefs.length !== 1 ? "fixer work order names no single disposition outputRef"
            : null;
  },
});

const CLI_OPTIONS = {
  repo: { type: "string" }, pr: { type: "string" }, "head-sha": { type: "string" }, phase: { type: "string" },
  "act-list-file": { type: "string" }, gate: { type: "string" }, "threads-file": { type: "string" }, "review-id": { type: "string" }, "ci-file": { type: "string" }, "completion-only": { type: "boolean" }, "reclaim-stale-lock": { type: "boolean" },
  "operator-focus-file": { type: "string" },
  "tmp-root": { type: "string" }, harness: { type: "string" }, help: { type: "boolean", short: "h" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
} as const;

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), fetchPr, fetchReview }: { cwd?: string; fetchPr?: typeof defaultFetchPr; fetchReview?: typeof defaultFetchReview } = {}) {
  const { values } = parseArgs({ args: argv, options: CLI_OPTIONS });
  if (values.help) {
    process.stdout.write(`${USAGE}\n\n${JQ_OUTPUT_USAGE}\n`);
    return 0;
  }
  const required = (["repo", "pr", "head-sha", "phase", "harness"] as const).filter((key) => !values[key]);
  if (required.length > 0) {
    process.stderr.write(`missing --${required.join(", --")}\n${USAGE}\n`);
    return 2;
  }
  const jqSyntaxError = preflightJqFilter(values.jq);
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  if (values["tmp-root"]) assertTmpRootOutsideLinkedWorktree(path.resolve(cwd, values["tmp-root"]), resolveRepoRoot(cwd));
  const emit = (payload: unknown) => emitResult(payload, { jq: values.jq, silent: values.silent, fields: values.fields });
  if (values["operator-focus-file"] === "") {
    process.stderr.write(`--operator-focus-file must not be an empty value; pass a path or omit the flag\n${USAGE}\n`);
    return 2;
  }
  try {
    assertDispatchAdapter("fixer", values.harness!); // refuse an unknown harness before emitting
    const plan = await emitFixerWorkOrder({
      // The `required` check above covers each asserted flag.
      harness: values.harness, repo: values.repo!, pr: values.pr!, headSha: values["head-sha"]!.toLowerCase(), phase: values.phase!,
      actListFile: values["act-list-file"], gate: values.gate, threadsFile: values["threads-file"], reviewId: values["review-id"], ciFile: values["ci-file"], completionOnly: values["completion-only"] === true, reclaimStaleLock: values["reclaim-stale-lock"] === true,
      ...(values["operator-focus-file"] ? { operatorFocusFile: values["operator-focus-file"] } : {}), cwd,
      ...(values["tmp-root"] ? { tmpRoot: path.resolve(cwd, values["tmp-root"]) } : {}),
      ...(fetchPr ? { fetchPr } : {}),
      ...(fetchReview ? { fetchReview } : {}),
    });
    const { workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath, joinRef, fixerModel, staleLockReclaimed, prBodyItems } = plan;
    // The Claude or Pi dispatch `model` is the config-resolved fixer model; the frontmatter stays the fallback.
    const model = values.harness === "claude" || values.harness === "pi" ? fixerModel : null;
    const dispatchPayload = buildFixerDispatchPayload({ harness: values.harness!, plan, cwd, model });
    return emit({ ok: true, workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, dispatchPayload, planPath, joinRef, ...(staleLockReclaimed ? { staleLockReclaimed } : {}), ...(prBodyItems ? { prBodyItems } : {}) });
  } catch (err) {
    if (!(err instanceof Refusal || err instanceof WorkOrderRefusal || err instanceof OperatorFocusRefusal)) throw err;
    return emit({ ok: false, ...(err.refusal ? { refusal: err.refusal } : {}), error: err.message, recovery: err.recovery });
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseArgs({ args: process.argv.slice(2), options: CLI_OPTIONS }).values.help);
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
