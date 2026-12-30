/**
 * The reads of gate rounds: the verdict evidence, the findings-log ledgers, the round number and the
 * gate-authored review threads.
 */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isCleanDraftVerdict } from "@dev-loops/core/loop/pr-gate-coordination";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { matchGateReviewCommentHeader, summarizeGateReviewCommentMarkers, summarizeGateReviewComments } from "@dev-loops/core/github/gate-verdict-comment";
import { JUDGE_DISPOSITIONS, VALID_SEVERITIES, normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import { flattenPaginatedSlurp, ghJson } from "@dev-loops/core/github/gh";
import { listIssueComments, listRestPrReviews, prReviewsApiArgs } from "@dev-loops/core/github/pr-reads";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import {
  resolveDraftGateRoundResetMs,
  summarizeCopilotReviews,
} from "../_core-helpers.mts";
import { runGitCommand } from "../lib/git-delta.mts";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { buildReviewHeaderMarker } from "./_verdict-body.mts";
import { parseFindingMarker, parseReviewHeaderMarker, resolveTrustedEvidencePredicate, reviewHeaderMarkers, unreadableFindingMarkers } from "./_finding-markers.mts";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { carryFromPostedVerdict } from "./_carried-verdict.mts";
import { buildLogPath } from "./_gate-artifact-paths.mts";
import { OUT_OF_BAND_WRITE, readSealed } from "./_gate-artifact-seal.mts";
import { BODY_EXCERPT_MAX_CHARS, fetchAllReviewThreads, type ReviewThread, type ThreadReadOptions } from "./_review-threads-read.mts";
import { captureParsedReviewThreads } from "./_review-thread-mutations.mts";
import { GATE_NAMES, GATE_VERDICTS } from "./_gate-names.mts";

type Gh = { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof defaultRunChild; repoRoot?: string };
type Target = { repo: string; pr: number | string };
type LedgerLookup = { repo: string; pr: number | string; gate: string; headSha: string; tmpRoot?: string; repoRoot: string; onUnread?: () => void };
type CountedThread = { isResolved?: boolean; author?: string | null; body?: unknown; commentId?: number | string | null };

// The one predicate for "counts as a submitted review with content": every
// consumer (verdict evidence, round resolution, fingerprint suppression) MUST
// share this function, never restate the expression — two restatements
// drifted apart once already.
function isSubmittedReview(r: any) {
  return Boolean(r) && typeof r === "object" && r.state !== "PENDING"
    && typeof r.submitted_at === "string" && r.submitted_at.trim().length > 0
    && typeof r.body === "string" && r.body.trim().length > 0;
}

export function normalizePrReviewsPayload(payload: unknown) {
  return (flattenPaginatedSlurp(payload) as any[])
    .filter(isSubmittedReview)
    .map((r) => ({
      id: r.id,
      body: r.body,
      // The gate round's single visible surface is a PR review, so the poster
      // needs to know a verdict came from here (PUT pulls/reviews/{id}) rather
      // than from the legacy issue-comment stream (PATCH issues/comments/{id}).
      surface: "review",
      html_url: typeof r.html_url === "string" ? r.html_url : null,
      created_at: r.submitted_at,
      updated_at: r.submitted_at,
    }));
}

const VALID_LEDGER_VERDICTS = new Set<unknown>(GATE_VERDICTS);
const VALID_GATES = new Set<unknown>(GATE_NAMES);

/**
 * GATE-EXEC-THREAD-DISPOSITION: the fingerprints the coordinator closed with a decline reply for the round logged at `since` (ms).
 * One reply posted after the round's ledger was logged binds the thread to that round: an earlier round's close replies predate it.
 * A merged thread counts only when every member fingerprint is in `actFps`, as the coordinator replies `rejected` only then.
 * No usable `since` closes nothing.
 */
export function declineClosedFingerprints(resolvedGateThreads: Array<{ fps: string[]; unreadable?: unknown[]; repliedAt: number[] }> | null | undefined, since: number, actFps: Set<string>) {
  const closed = new Set<string>();
  if (!Number.isFinite(since)) return closed;
  for (const { fps, unreadable = [] as unknown[], repliedAt } of resolvedGateThreads ?? []) {
    // A fingerprint of an unreadable marker never counts as closed.
    if (repliedAt.some((t) => t > since) && fps.every((fp) => actFps.has(fp))) fps.filter((fp: unknown) => !unreadable.includes(fp)).forEach((fp) => closed.add(fp));
  }
  return closed;
}

// ---------------------------------------------------------------------------
// Ledger read + validate
// ---------------------------------------------------------------------------

export const PRIOR_ITEM_STATUSES = Object.freeze(["addressed", "not_addressed", "not_checked"]);

/**
 * The `priorItems` of a ledger (the earlier items of a `review` round and their status). Tolerant by design: no content refuses a round,
 * so a non-array gives [] and an entry without a string id is dropped; an unknown status reads as `not_checked`.
 * @returns {Array<{ id: string, status: string, evidence?: string, summary?: string }>}
 */
export function normalizePriorItems(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const items: Array<{ id: string; status: string; evidence?: string; summary?: string }> = [];
  for (const entry of raw) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const evidence = text(entry.evidence);
    const summary = text(entry.summary);
    items.push({
      id,
      status: PRIOR_ITEM_STATUSES.includes(entry.status) ? entry.status : "not_checked",
      ...(evidence ? { evidence } : {}),
      ...(summary ? { summary } : {}),
    });
  }
  return items;
}

/**
 * Read and validate a write-gate-findings-log.mjs ledger.
 * `errorFactory` lets a CLI attach its own `usage` payload to every validation
 * failure without this module knowing about any one CLI's usage text.
 */
export async function readGateFindingsLedger(ledgerPath: string, { errorFactory = (message: string) => new Error(message), requireSeal = false }: { errorFactory?: (message: string) => Error; requireSeal?: boolean } = {}) {
  const fail = (message: string) => errorFactory(message);
  let raw: string;
  try {
    raw = await readSealed(ledgerPath, { requireSeal });
  } catch (err: any) {
    if (err?.code === OUT_OF_BAND_WRITE) throw err;
    throw fail(`Cannot read gate findings ledger "${ledgerPath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail(`Gate findings ledger "${ledgerPath}" must contain valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw fail(`Gate findings ledger "${ledgerPath}" must contain a JSON object`);
  }
  const { repo, pr, gate, headSha, verdict, findings } = parsed;
  // The consolidator's computed verdict, threaded from `--ledger-out`'s
  // wrapper by write-gate-findings-log.mjs. Optional and additive: when absent
  // the ledger reads exactly as before (inline and fallback paths unaffected).
  // Fail closed on a present-but-invalid value rather than silently treating it
  // as absent (GATE-COMMENT-VERDICT-VALUES): a malformed `overallVerdict` must not let a contradicting
  // `--verdict` slip through enforcement by defaulting to "no overallVerdict".
  const overallVerdictRaw = parsed.overallVerdict;
  if (overallVerdictRaw !== undefined) {
    if (!VALID_LEDGER_VERDICTS.has(overallVerdictRaw)) {
      throw fail(`Gate findings ledger "${ledgerPath}" "overallVerdict" must be clean, findings_present, or blocked (got: ${JSON.stringify(overallVerdictRaw)})`);
    }
  }
  let repoSlug: string;
  try {
    const { owner, name } = parseRepoSlug(typeof repo === "string" ? repo.trim() : repo);
    repoSlug = `${owner}/${name}`;
  } catch {
    throw fail(`Gate findings ledger "${ledgerPath}" "repo" must be an owner/name slug (the expected file is the durable findings log at tmp/gate-findings/<owner-name>/pr-<N>/<gate>-<headSha>.json, the path write-gate-findings-log.mjs writes and the round result returns)`);
  }
  if (!Number.isInteger(pr) || pr <= 0) {
    throw fail(`Gate findings ledger "${ledgerPath}" is missing a valid "pr" number`);
  }
  if (!VALID_GATES.has(gate)) {
    throw fail(`Gate findings ledger "${ledgerPath}" "gate" must be draft_gate or pre_approval_gate`);
  }
  const fullHeadSha = normalizeFullHeadSha(headSha);
  if (fullHeadSha === null) {
    throw fail(`Gate findings ledger "${ledgerPath}" "headSha" must be the full 40- or 64-char hex commit SHA`);
  }
  if (!VALID_LEDGER_VERDICTS.has(verdict)) {
    throw fail(`Gate findings ledger "${ledgerPath}" "verdict" must be clean, findings_present, or blocked`);
  }
  if (!Array.isArray(findings)) {
    throw fail(`Gate findings ledger "${ledgerPath}" "findings" must be an array`);
  }
  findings.forEach((f: any, i: number) => {
    if (f && typeof f === "object") f.severity = normalizeSeverity(f.severity);
    if (!f || typeof f !== "object" || !VALID_SEVERITIES.has(f.severity) || typeof f.angle !== "string" || typeof f.summary !== "string") {
      throw fail(`Gate findings ledger "${ledgerPath}" findings[${i}] is malformed (expected {severity, angle, summary})`);
    }
    if ("line" in f && f.line !== undefined && (!Number.isInteger(f.line) || f.line < 1)) {
      throw fail(`Gate findings ledger "${ledgerPath}" findings[${i}].line must be a positive integer`);
    }
    // A non-canonical judge disposition must never reach the composed verdict.
    if (f.judgeDisposition != null && !JUDGE_DISPOSITIONS.includes(f.judgeDisposition)) {
      throw fail(`Gate findings ledger "${ledgerPath}" findings[${i}].judgeDisposition must be one of: ${JUDGE_DISPOSITIONS.join(", ")}`);
    }
    // The operator-visibility signal (see buildFindingMarker's own doc) is
    // optional, boolean-only. A malformed value fails closed here instead of
    // silently coercing to falsy, so a producer's typo is a ledger-write
    // error, not a silently over-broad "resolved, not filed" default.
    if ("operatorVisible" in f && f.operatorVisible !== undefined && typeof f.operatorVisible !== "boolean") {
      throw fail(`Gate findings ledger "${ledgerPath}" findings[${i}].operatorVisible must be a boolean`);
    }
    if ("files" in f && f.files !== undefined) {
      if (!Array.isArray(f.files)) {
        throw fail(`Gate findings ledger "${ledgerPath}" findings[${i}].files must be an array`);
      }
      f.files.forEach((entry: unknown, j: number) => {
        if (typeof entry !== "string" || entry.trim().length === 0) {
          throw fail(`Gate findings ledger "${ledgerPath}" findings[${i}].files[${j}] must be a non-empty string`);
        }
      });
    }
  });
  // Trim each files[] entry so the SAME finding fingerprints identically
  // regardless of which ledger writer produced it (write-gate-findings-log.mjs
  // filters blank entries but does not trim; a hand-authored path can carry an
  // untrimmed value). fingerprintFinding also trims defensively, but
  // normalizing here keeps every downstream consumer (isLocatableFinding's
  // commentable-set lookup, the posted review `path`, the Location line) on the same trimmed value too.
  const normalizedFindings: any[] = findings.map((f: any) => (
    Array.isArray(f.files) ? { ...f, files: f.files.map((entry: string) => entry.trim()) } : f
  ));
  // `provenance` is passed through UNVALIDATED (write-gate-findings-log.mjs
  // validates it at write time via provenanceConsistencyError, only when
  // the keyed fan-in ledger supplies it); a reader that needs to trust it (e.g.
  // upsert-checkpoint-verdict.mjs's withheld-tier mandatory-angle check)
  // re-validates with the same function rather than assuming a hand-edited
  // or shadow ledger is honest.
  const provenance = parsed.provenance !== undefined ? parsed.provenance : null;
  // The inline reason the poster reads when --inline-reason is absent. Optional; a non-string value fails closed.
  if (parsed.inlineReason !== undefined && typeof parsed.inlineReason !== "string") {
    throw fail(`Gate findings ledger "${ledgerPath}" "inlineReason" must be a string`);
  }
  // The reviewer-verified AC/DoD labels the pre_approval_gate poster ticks.
  // Optional; a malformed value fails closed so a typo can never tick a label.
  const verifiedItems = parsed.verifiedItems;
  if (verifiedItems !== undefined
    && (!Array.isArray(verifiedItems) || verifiedItems.some((item: unknown) => typeof item !== "string" || item.trim().length === 0))) {
    throw fail(`Gate findings ledger "${ledgerPath}" "verifiedItems" must be an array of non-empty strings`);
  }
  // The writer emits only these modes; a drifted value would silently skip the fan-out judge-coverage refusal.
  if (parsed.executionMode !== undefined && parsed.executionMode !== "inline_single_agent" && parsed.executionMode !== "fanout_fanin") {
    throw fail(`Gate findings ledger "${ledgerPath}" "executionMode" must be "inline_single_agent" or "fanout_fanin"`);
  }
  return {
    repo: repoSlug, pr: pr as number, gate: gate as string, headSha: fullHeadSha, verdict: verdict as string, findings: normalizedFindings, provenance,
    ...(typeof parsed.loggedAt === "string" ? { loggedAt: parsed.loggedAt as string } : {}),
    overallVerdict: overallVerdictRaw !== undefined ? overallVerdictRaw : null,
    executionMode: parsed.executionMode,
    // Unvalidated text: the poster collapses, wraps and length-checks it like the --inline-reason flag.
    ...(typeof parsed.inlineReason === "string" ? { inlineReason: parsed.inlineReason as string } : {}),
    ...(requireSeal ? { roundIdentity: parsed.roundIdentity } : {}),
    verifiedItems: verifiedItems === undefined ? [] : (verifiedItems as string[]).map((item) => item.trim()),
    priorItems: normalizePriorItems(parsed.priorItems),
    ...(typeof parsed.followUpFromHead === "string" && parsed.followUpFromHead ? { followUpFromHead: parsed.followUpFromHead as string } : {}),
    // The record of --amend-text; its presence disqualifies the ledger as pre-approval closing evidence.
    ...(parsed.amendments !== undefined ? { amendments: parsed.amendments } : {}),
    prBodySha256: BODY_DIGEST_RE.test(parsed.prBodySha256) ? parsed.prBodySha256 as string : null,
    // Unvalidated: the tick poster compares its digest to the PR body's, so a malformed stamp never matches.
    specAuthority: parsed.specAuthority,
  };
}

// ---------------------------------------------------------------------------
// Verdict evidence
// ---------------------------------------------------------------------------

export async function listPrReviews({ repo, pr }: Target, { env, ghCommand, runChild }: Gh) {
  const payload = await ghJson(prReviewsApiArgs(repo, pr), { env, ghCommand, runChild });
  // A PENDING (unsubmitted) review must never feed round resolution or
  // fingerprint suppression any more than it may feed verdict evidence.
  return (flattenPaginatedSlurp(payload) as any[])
    .filter(isSubmittedReview)
    .map((r) => ({
      id: Number.isInteger(r.id) ? r.id as number : null,
      body: r.body as string,
      submitted_at: r.submitted_at as string,
      author: typeof r?.user?.login === "string" && r.user.login.length > 0 ? r.user.login as string : null,
      // Trust inputs for filterTrustedRoundInputs (ADR 0248).
      user: r?.user ?? null,
      author_association: r?.author_association ?? null,
    }));
}

/**
 * Read every comment-shaped body a gate verdict can live on: the issue-comment
 * stream (verdicts posted by earlier versions) plus the PR review stream (the
 * round's single visible surface today). The reviews read is FAIL-OPEN (a
 * legacy issue-comment verdict still validates on its own); the issue-comment
 * read stays fail-closed.
 *
 * When `reportSurfaces` is set, the caller gets back `{ comments, surfaces }`
 * listing exactly the surfaces successfully read — never a review surface
 * whose read failed — so an audit consumer never overclaims a silently
 * failed review read, while every other caller keeps the fail-open default.
 */
export async function fetchGateEvidenceComments({ repo, pr }: Target, { env, ghCommand, runChild = defaultRunChild, reportSurfaces = false }: Gh & { reportSurfaces?: boolean } = {}): Promise<any> {
  const rawComments: any[] = await listIssueComments({ repo, pr } as Parameters<typeof listIssueComments>[0], { env, ghCommand, runChild } as Parameters<typeof listIssueComments>[1]);
  const surfaces: string[] = [];
  let reviewSurfaceRead = false;
  let rawReviews: any[] = [];
  try {
    rawReviews = await listRestPrReviews({ repo, pr } as Parameters<typeof listRestPrReviews>[0], { env, ghCommand, runChild } as Parameters<typeof listRestPrReviews>[1]);
    reviewSurfaceRead = true;
  } catch {
    // Non-fatal: continue on the issue-comment stream alone.
  }
  const isTrusted = await resolveTrustedEvidencePredicate([...rawComments, ...rawReviews], { env, ghCommand, runChild });
  const comments: any[] = rawComments.filter(isTrusted);
  comments.push(...normalizePrReviewsPayload(rawReviews.filter(isTrusted)));
  if (reviewSurfaceRead) surfaces.push("review");
  surfaces.push("issue_comment");
  return reportSurfaces ? { comments, surfaces } : comments;
}

/**
 * The draft-gate-adjusted Copilot round count (AC5): the one derivation the
 * handoff and the request tool share, so both feed the same count to the
 * round-cap predicate. Reads the gate evidence once the raw count reaches the
 * cap, applies resolveDraftGateRoundResetMs, and recounts the reviews. A
 * reset only lowers the count, so an unavailable head (a failed gh read), a
 * gate-evidence read failure, or no reset returns the raw count: a null head
 * would read every clean draft_gate as off-head and must never lower it.
 */
export async function resolveDraftGateAdjustedRoundCount({ repo, pr, currentHeadSha, reviews, rawCount, effectiveCap }: Target & { currentHeadSha?: string | null; reviews?: any[] | null; rawCount: number; effectiveCap?: number | null }, runtime?: Gh) {
  if (!Number.isInteger(rawCount) || (Number.isInteger(effectiveCap) && rawCount < (effectiveCap as number))) return rawCount;
  const headSha = typeof currentHeadSha === "string" ? currentHeadSha.trim() : "";
  if (!headSha) return rawCount;
  try {
    const gateSummary = summarizeGateReviewComments(await fetchGateEvidenceComments({ repo, pr }, runtime));
    const draftGateResetAtMs = resolveDraftGateRoundResetMs({ draftGate: gateSummary?.draft_gate, currentHeadSha: headSha });
    if (draftGateResetAtMs == null) return rawCount;
    return summarizeCopilotReviews(reviews ?? [], { headSha, draftGateResetAtMs }).completedCopilotReviewRounds ?? rawCount;
  } catch {
    return rawCount;
  }
}

// ---------------------------------------------------------------------------
// Gate-authored review threads
// ---------------------------------------------------------------------------

/**
 * Count unresolved GATE-AUTHORED review threads — threads whose first comment
 * was authored by the gate's own login (`login`) and carries a
 * `dev-loops:finding` marker, readable or not (any severity). This is the gate-close predicate
 * (GATE-EXEC-FINDING-THREADS) fetchDraftGateEvidence wires in: a clean verdict alone no longer
 * satisfies the gate — every gate-authored thread must be resolved
 * (closed by the disposition pass: defer, reject, fixed-act, evidence-only or PR-body act) first.
 *
 * When `login` is `null`, the author-identity check is skipped and the count
 * is MARKER-ONLY (any unresolved thread carrying a finding marker) — a
 * deliberately fail-closed proxy: a foreign comment quoting a real marker
 * over-counts and blocks (safe) rather than under-counting and proceeding.
 * The disposition pass uses author identity because it MUTATES threads
 * (forgery matters there); this read-only counter accepts the marker-only
 * fallback so a caller without a resolved login can still assert the
 * gate-close invariant without an extra `api user` round-trip.
 *
 * `threads` is the shape `fetchAllReviewThreads` (_review-threads-read.mts)
 * returns: `{ author, body, isResolved, ... }`.
 */
export function countUnresolvedGateAuthoredThreads(threads: CountedThread[], login?: string | null) {
  // A non-array `threads` is a caller contract violation; the fail-closed
  // posture is to THROW (callers treat the unreadable state as -1/blocked)
  // rather than silently coerce to [] and under-count dangling threads.
  if (!Array.isArray(threads)) {
    throw new Error(`countUnresolvedGateAuthoredThreads: threads must be an array, got ${typeof threads}`);
  }
  return countUnresolvedGateAuthoredThreadsBySeverity(threads, login).total;
}

/**
 * Same predicate as countUnresolvedGateAuthoredThreads, split by severity
 * bucket ("question", "nit", and every other (defect: high/medium/low)
 * gate-authored severity; the comment IDs of threads with an unreadable marker go
 * in `unreadable`) so a refusal surface (ready-for-review.mjs) can
 * name a remedy specific to each reported blocking reason, instead of one
 * generic instruction that cannot clear every case: a judge-rejected
 * question is closed by a close-gate-findings rerun, not by fixer triage
 * (GATE-EXEC-FINDING-THREADS, ADR 0088), and a nit is never a fixer target
 * at all — it is closed by the disposition
 * pass (close-gate-findings.mjs) on a judge reject, a judge defer or an evidence-only judge act, unlike a defect severity, which the fixer
 * DOES triage (see gate-review-sub-loop-contract.md, SEVERITY_ORDER's
 * NON_DEFECT_SEVERITIES in gate-fanin.mts). `total` always equals
 * countUnresolvedGateAuthoredThreads's own result for the SAME
 * threads/login — this only changes how the total is split, never the total
 * itself, so the two functions can never disagree on the count.
 */
export function countUnresolvedGateAuthoredThreadsBySeverity(threads: CountedThread[], login?: string | null) {
  if (!Array.isArray(threads)) {
    throw new Error(`countUnresolvedGateAuthoredThreadsBySeverity: threads must be an array, got ${typeof threads}`);
  }
  const loginKnown = typeof login === "string" && login.length > 0;
  let question = 0;
  let nit = 0;
  let other = 0;
  const unreadable: unknown[] = [];
  for (const thread of threads) {
    if (thread.isResolved) continue;
    if (loginKnown && thread.author !== login) continue;
    // An unreadable marker never counts as closed, and no close pass selects its thread, so it gets its own list and remedy.
    if (unreadableFindingMarkers(thread.body as string).length > 0) {
      unreadable.push(thread.commentId);
      continue;
    }
    const marker = parseFindingMarker(thread.body as string);
    if (!marker) continue;
    if (marker.severity === "question") question += 1;
    else if (marker.severity === "nit") nit += 1;
    else other += 1;
  }
  return { total: question + nit + other + unreadable.length, question, nit, other, unreadable };
}

/**
 * Map the raw GraphQL review-thread nodes `fetchGithubReviewThreadsPayload`
 * (capture-review-threads.mjs) returns onto the `{ author, body, isResolved }`
 * shape `countUnresolvedGateAuthoredThreads` consumes, then count unresolved
 * gate-authored threads. `login` defaults to `null` (MARKER-ONLY, the
 * pre-existing fail-closed proxy every caller that never resolves a login
 * keeps getting unchanged) — a caller that HAS resolved the authenticated
 * login (ADR 0088: detect-pr-gate-coordination-state.mjs, to count the exact
 * same set close-gate-findings.mjs/ready-for-review.mjs count, not a wider
 * marker-only superset) passes it through to narrow the count to AUTHOR
 * identity, same as `countUnresolvedGateAuthoredThreads` itself. Lets a
 * caller that already fetched the raw thread payload reuse it for the
 * gate-close assertion instead of issuing a second thread walk.
 */
export function countUnresolvedGateAuthoredThreadsFromRawNodes(rawNodes: any[], login: string | null = null) {
  // A non-array `rawNodes` is a caller contract violation; fail CLOSED — let
  // the Error propagate (detect-checkpoint-evidence sets
  // unresolvedGateThreadCount = -1/blocked) rather than silently coerce to
  // [] and under-count.
  if (!Array.isArray(rawNodes)) {
    throw new Error(`countUnresolvedGateAuthoredThreadsFromRawNodes: rawNodes must be an array, got ${typeof rawNodes}`);
  }
  const threads = rawNodes.map((node) => {
    const firstComment = node?.comments?.nodes?.[0] ?? null;
    return {
      author: typeof firstComment?.author?.login === "string" && firstComment.author.login.length > 0
        ? firstComment.author.login as string
        : null,
      body: typeof firstComment?.body === "string" ? firstComment.body as string : "",
      isResolved: Boolean(node?.isResolved),
    };
  });
  return countUnresolvedGateAuthoredThreads(threads, login);
}

/**
 * Fetch the unresolved gate-authored thread count AND its severity breakdown
 * for a PR, from ONE thread fetch. Resolves the authenticated login once (the
 * trust boundary for the gate-authored provenance decision, identical to
 * `selectDispositionTargets`' author check) and lists review threads once,
 * reusing that same fetch for both countUnresolvedGateAuthoredThreads (the
 * total fetchUnresolvedGateThreadState below returns) and
 * countUnresolvedGateAuthoredThreadsBySeverity (the breakdown
 * fetchDraftGateEvidence's `unresolvedGateThreadBreakdown` field returns) — no
 * extra gh round-trip for the breakdown. Throws on gh failure — callers
 * (fetchDraftGateEvidence) catch and treat the unreadable state as
 * fail-closed (-1): the gate cannot assert 0 unresolved, so it blocks rather
 * than guessing clean.
 */
async function fetchUnresolvedGateThreadState({ repo, pr }: Target, gh: Gh) {
  const login = await resolveAuthenticatedLogin(gh);
  // Full bodies: a listing excerpt can cut a marker of a merged comment, which would then read as unreadable.
  const threads = await fetchAllReviewThreads({ repo, pr }, { ...gh, bodyMax: Infinity });
  return {
    count: countUnresolvedGateAuthoredThreads(threads, login),
    breakdown: countUnresolvedGateAuthoredThreadsBySeverity(threads, login),
  };
}

/**
 * Summarize the draft-gate evidence the `gh pr ready` guards decide on, read
 * from BOTH surfaces. One function so the hook guard (pre-pr-ready-gate.mjs)
 * and the wrapper that performs the transition (ready-for-review.mjs) can never
 * disagree about what counts as evidence.
 *
 * A clean verdict alone is not sufficient (see countUnresolvedGateAuthoredThreads):
 * the gate-close assertion here also refuses ready-for-review while any
 * gate-authored thread still dangles. `unresolvedGateThreadCount` is
 * fail-closed (-1) when the thread/login state cannot be read.
 */
export async function fetchDraftGateEvidence({ repo, pr, headSha }: Target & { headSha?: string | null }, gh: Gh) {
  const comments = await fetchGateEvidenceComments({ repo, pr }, gh);
  const summary = summarizeGateReviewComments(comments).draft_gate;
  const markers: any = summarizeGateReviewCommentMarkers(comments, { headSha } as Parameters<typeof summarizeGateReviewCommentMarkers>[1]);
  const marker = markers.draft_gate;
  const preMarker = markers.pre_approval_gate;
  const draftGate: any = summary ? { ...summary, visible: true } : { visible: false };
  const anyHeadMarkers: any = summarizeGateReviewCommentMarkers(comments);
  // A clean marker at an earlier head may carry across a base-only merge (ADR 0186), recomputed from git facts.
  // CI and thread checks stay with the callers. Read-only: no carried-heads record is written here.
  const resolveMarker = async (gate: string, current: any) => {
    let resolved: any = current
      ? { ...current, visible: true, contractComplete: current.contractComplete === true }
      : { visible: false, contractComplete: false };
    if (current && headSha?.startsWith(current.headSha ?? "\0")) return resolved;
    const anyHead = anyHeadMarkers[gate];
    const candidate = anyHead ? { ...anyHead, visible: true, contractComplete: anyHead.contractComplete === true } : null;
    if (candidate) {
      // Only an actual carry replaces the marker: a non-carry candidate (e.g. an abbreviated-head legacy marker) must not
      // become the strict current-head marker.
      const carried: any = await carryFromPostedVerdict(candidate, {
        gate, repo, pr, currentHeadSha: headSha, repoRoot: gh.repoRoot ?? resolveRepoRoot(process.cwd()), env: gh.env,
        runJson: (args: string[]) => ghJson(args, { env: gh.env, ghCommand: gh.ghCommand, runChild: gh.runChild }), comments: [...comments],
      } as Parameters<typeof carryFromPostedVerdict>[1]);
      if (carried.carriedFrom) resolved = carried;
    }
    return resolved;
  };
  const draftGateMarker = await resolveMarker("draft_gate", marker);
  const preApprovalGateMarker = await resolveMarker("pre_approval_gate", preMarker);
  const markerClean = (m: any) => Boolean(
    m.visible && m.headSha && headSha && headSha.startsWith(m.headSha) && m.verdict === "clean" && m.contractComplete,
  );
  // The verdict-clean flags below stay VERDICT-ONLY so a verdict/head mismatch
  // is reported distinctly from an unresolved-thread mismatch; the
  // unresolved-gate-authored-thread count is a SEPARATE field the callers
  // (pre-pr-ready-gate / ready-for-review) assert alongside it. Fail-closed
  // (-1) when the thread/login state is unreadable: the
  // callers treat a non-zero count (including -1) as gate-close-blocked.
  // `unresolvedGateThreadBreakdown` (ADR 0088) lets a caller (ready-for-review.mjs)
  // name a remedy specific to each reported blocking reason; it stays the
  // all-zero default on a fail-closed (-1) read, same as the count.
  let unresolvedGateThreadCount: number;
  let unresolvedGateThreadBreakdown = { total: 0, question: 0, nit: 0, other: 0, unreadable: [] as unknown[] };
  try {
    const state = await fetchUnresolvedGateThreadState({ repo, pr }, gh);
    unresolvedGateThreadCount = state.count;
    unresolvedGateThreadBreakdown = state.breakdown;
  } catch {
    unresolvedGateThreadCount = -1;
  }
  // Marker match: the current head starts with the marker's recorded (often
  // abbreviated) head SHA.
  const currentHeadClean = markerClean(draftGateMarker);
  // Legacy (non-marker) draft_gate verdict.
  const cleanEvidenceExists = isCleanDraftVerdict(draftGate);
  const legacyHeadMatch = Boolean(!currentHeadClean && cleanEvidenceExists && headSha && headSha.startsWith(draftGate.headSha));
  return {
    draftGate,
    draftGateMarker,
    preApprovalGateMarker,
    unresolvedGateThreadCount,
    unresolvedGateThreadBreakdown,
    currentHeadClean,
    cleanEvidenceExists,
    effectiveHeadClean: currentHeadClean || legacyHeadMatch,
  };
}

// ---------------------------------------------------------------------------
// Round determination
// ---------------------------------------------------------------------------

// A genuine gate verdict surface always carries upsert-checkpoint-verdict.mjs's
// own render header ("### Gate review: `<gate>`") — a literal shape no other
// machine-authored gate artifact renders. Matching that (matchGateReviewCommentHeader),
// rather than the lenient field parser, is what keeps this count scoped to
// real verdicts; it is line-start anchored, so a quoted header in a reply
// can't count.
//
// Round source (A) is the SIZE of the SET of distinct reviewed-head SHAs
// (the literal "**Reviewed head SHA:**" line) collected across BOTH the
// PR-review and issue-comment streams, never an additive raw count: a
// verdict for the SAME head can exist on both streams (the sanctioned
// producer posts reviews; historical/hand-posted verdicts live on issue
// comments), so deduping by head means duplication can never inflate the
// round and end the medium fix window early.
const REVIEWED_HEAD_SHA_RE = /^\*\*Reviewed head SHA:\*\*\s*`([0-9a-f]{7,64})`\s*$/m;

function extractReviewedHeadSha(body: unknown) {
  const match = typeof body === "string" ? body.match(REVIEWED_HEAD_SHA_RE) : null;
  return match ? match[1].toLowerCase() : null;
}

export function collectVerdictHeadShas(comments: any[], gate: string, headShas: Set<string>) {
  for (const comment of comments) {
    if (matchGateReviewCommentHeader(comment?.body) !== gate) continue;
    const headSha = extractReviewedHeadSha(comment.body);
    if (headSha) headShas.add(headSha);
  }
}

// Scoped strictly to review bodies carrying THIS gate's own header marker —
// never mixes draft_gate/pre_approval_gate round numbers. Only the header's
// own round= is read: an inline-comment finding marker never appears in a
// review BODY at all (only in the separate review comment GitHub attaches
// it to), so scanning finding markers here could never find a round the
// header does not already carry.
export function crossCheckRoundFromReviewBodies(bodies: unknown[], gate: string) {
  let max = 0;
  for (const body of bodies) {
    const header = parseReviewHeaderMarker(body as string);
    if (!header || header.gate !== gate) continue;
    max = Math.max(max, header.round);
  }
  return max;
}

// Shared by the round cross-check (countLocalFindingsLogFiles) and the
// reject-close judge-disposition lookup (findJudgeDispositionForFingerprint,
// below) — both need the same repo/pr/gate local findings-log directory and
// filename set, and must never resolve a different one for the same inputs.
export async function listLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot }: LedgerLookup) {
  const samplePath = buildLogPath({ repo, pr, gate, headSha, tmpRoot } as Parameters<typeof buildLogPath>[0]);
  const dir = path.resolve(repoRoot, path.dirname(samplePath));
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err: any) {
    // An absent directory (ENOENT — the fresh-worktree/no-prior-round case)
    // is a genuine cache miss: treat it as an empty history. Any OTHER
    // readdir failure (EACCES, EIO, ENOTDIR, ...) means the directory's real
    // contents are simply unknown, not empty — rethrow so callers that must
    // fail closed on this (findJudgeDispositionForFingerprint, below) can
    // tell the two cases apart, rather than silently surfacing "no local
    // history" for a directory that may well hold a disagreeing verdict.
    if (err?.code === "ENOENT") return { dir, filenames: [] as string[] };
    throw err;
  }
  const prefix = `${gate}-`;
  // Sorted so the matches[0]/winners[0] tie-break in
  // findJudgeDispositionForFingerprint below is filesystem-order independent
  // (readdir order is not guaranteed lexical — e.g. ext4 hash order vs APFS —
  // so an unsorted list would let the same inputs post different reply text
  // on different machines).
  return { dir, filenames: entries.filter((name) => name.startsWith(prefix) && name.endsWith(".json")).sort() };
}

// A findings log is `<gate>-<full sha>.json` or a retained same-head round `<gate>-<full sha>.round-<n>.json`. Sidecars (`.act-list.json`, `.judged-ledger.json`, ...)
// share the prefix and suffix and never count as a round.
export function isFindingsLogName(gate: string, name: string) {
  return name.startsWith(`${gate}-`) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\.round-\d+)?\.json$/i.test(name.slice(gate.length + 1));
}

async function countLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot }: LedgerLookup) {
  // The round-number fallback count must never throw: unlike the
  // judge-disposition lookup below, an unreadable directory here just means
  // "count as if no prior local ledgers exist" — this caller has no
  // fail-closed obligation to preserve.
  try {
    const { filenames } = await listLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot });
    return filenames.filter((name) => isFindingsLogName(gate, name)).length;
  } catch {
    return 0;
  }
}

// Every judge-disposition match found across every local ledger file, before
// findJudgeDispositionForFingerprint below picks a winner among them.
async function collectLocalJudgeDispositionMatches({ dir, filenames, repo, pr, gate, fp, angle, onUnread }: { dir: string; filenames: string[]; repo: string; pr: number | string; gate: string; fp: string; angle?: string; onUnread?: () => void }) {
  const matches: any[] = [];
  for (const filename of filenames) {
    if (angle !== undefined && !isFindingsLogName(gate, filename)) continue;
    let parsed: any;
    try {
      const file = path.join(dir, filename);
      parsed = angle === undefined ? JSON.parse(await readFile(file, "utf8")) : await readGateFindingsLedger(file);
    } catch (error) {
      if (angle !== undefined) throw error;
      onUnread?.();
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    // A ledger's directory placement alone does not prove it belongs to
    // this repo/pr/gate: buildLogPath's repo slug collapses "owner/a-b" and
    // "owner-a/b" to the same directory segment, and a stale/hand-copied
    // ledger can otherwise land in the right directory with the wrong
    // content — cross-check the ledger's OWN recorded repo/pr/gate before
    // trusting any finding inside it.
    if (parsed.repo !== repo || String(parsed.pr) !== String(pr) || parsed.gate !== gate) continue;
    if (angle !== undefined && parsed.headSha !== filename.slice(gate.length + 1).split(".")[0].toLowerCase()) {
      throw new Error(`Invalid findings log ${filename}`);
    }
    // Same carry-forward eligibility gate write-gate-context.mjs applies before
    // trusting a prior ledger's dispositions (buildCarryForwardPlan,
    // resolve-angle-carry-forward.mjs): only `clean` or `findings_present` is a
    // genuinely CLOSED round. A `blocked`/other/missing verdict means a
    // truncated write, an aborted round, or a hand-edited ledger — its
    // findings' judgeDisposition fields carry no such guarantee, so a stale
    // `reject` from an unsettled round must never surface here either.
    if (parsed.verdict !== "clean" && parsed.verdict !== "findings_present") continue;
    const loggedAtMs = typeof parsed.loggedAt === "string" ? Date.parse(parsed.loggedAt) : NaN;
    const findings: any[] = Array.isArray(parsed.findings) ? parsed.findings : [];
    for (const finding of findings) {
      if (!finding || typeof finding !== "object") continue;
      if (angle !== undefined && finding.angle !== angle) continue;
      if (typeof finding.judgeDisposition !== "string" || finding.judgeDisposition.trim().length === 0) continue;
      let fpMatches: boolean;
      try {
        fpMatches = fingerprintFinding(finding) === fp;
      } catch {
        continue; // A malformed finding (no summary) can never fingerprint-match.
      }
      if (!fpMatches) continue;
      if (angle !== undefined && finding.remedyKind !== undefined && !["evidence_only", "pr_body"].includes(finding.remedyKind)) {
        throw new Error(`Invalid remedyKind in ${filename}`);
      }
      const reason = typeof finding.judgeReason === "string" && finding.judgeReason.trim().length > 0 ? finding.judgeReason.trim() : null;
      const rationale = typeof finding.judgeRationale === "string" && finding.judgeRationale.trim().length > 0
        ? finding.judgeRationale.trim()
        : null;
      matches.push({
        ...(angle !== undefined ? { finding } : {}),
        disposition: finding.judgeDisposition.trim(),
        rationale,
        reason,
        ...(finding.remedyKind === "evidence_only" || finding.remedyKind === "pr_body" ? { remedyKind: finding.remedyKind } : {}),
        verdictHeadSha: typeof parsed.headSha === "string" ? parsed.headSha : null,
        bodySha256: BODY_DIGEST_RE.test(parsed.prBodySha256) ? parsed.prBodySha256 : null,
        loggedAtMs: Number.isFinite(loggedAtMs) ? loggedAtMs : null,
      });
    }
  }
  return matches;
}

// The verdict head (the ledger's own headSha) of the matched candidates; omitted unless every candidate names the same one, so a pr-body baseline is never guessed.
// The ledger-recorded pr-body digest of the disposing round rides only when every candidate records the same one.
const BODY_DIGEST_RE = /^[0-9a-f]{64}$/;
const verdictHeadOf = (candidates: any[]): { findings?: any[]; headSha?: string; bodySha256?: string } => {
  const heads = new Set(candidates.map((m) => m.verdictHeadSha));
  const digests = new Set(candidates.map((m) => m.bodySha256));
  return {
    ...(candidates[0].finding ? { findings: candidates.map((m) => m.finding) } : {}),
    ...(heads.size === 1 && [...heads][0] ? { headSha: [...heads][0] } : {}),
    ...(digests.size === 1 && [...digests][0] ? { bodySha256: [...digests][0] } : {}),
  };
};

export type JudgeDisposition = {
  ambiguous?: boolean;
  disposition?: string;
  rationale?: string | null;
  reason?: string | null;
  remedyKind?: string;
  findings?: any[];
  headSha?: string;
  bodySha256?: string;
};

/**
 * Tier 2 of the reject-close judge-disposition lookup (close-gate-findings.mjs,
 * ADR 0088): scan every LOCAL findings-log ledger file for this repo/pr/gate
 * (any head/round — the judge may have rejected the finding several rounds
 * ago, and a re-raised finding is suppressed from the CURRENT ledger once
 * already posted, per collectSuppressedFingerprints) for a finding whose
 * fingerprint matches `fp` and carries a `judgeDisposition`. Multiple prior
 * ledgers can carry the SAME fingerprint with DIFFERENT dispositions (a
 * finding re-raised and re-judged across rounds) — this picks the match with
 * the GREATEST `loggedAt` (the most recently written ledger wins), never the
 * first one `readdir` happens to return (directory order is filesystem/SHA
 * order, not chronological). When the greatest `loggedAt` is unreadable/tied
 * across more than one candidate AND those candidates disagree on the
 * disposition, this returns `{ ambiguous: true }` rather than guessing — an
 * unordered disagreement must never let a rejected disposition win by
 * accident, or vice versa. That distinct shape (as opposed to a plain `null`
 * cache-miss) tells resolveJudgeRejection (close-gate-findings.mjs) to STOP
 * rather than fall through to tier 3's rendered-suffix lookup: tier 3 reads a
 * snapshot of whatever disposition the FIRST posting of this finding
 * rendered, which can be stale relative to the very disagreement tier 2 just
 * detected, and letting it win on tier 2's ambiguity would defeat the
 * fail-closed intent (ADR 0088). For an angle-bound lookup, an unreadable or
 * malformed log makes the history ambiguous. Otherwise a corrupt/unreadable local ledger file, one
 * whose own recorded repo/pr/gate does not match the inputs, or one whose
 * own `verdict` is not `clean`/`findings_present` (the same carry-forward
 * eligibility gate write-gate-context.mjs applies, buildCarryForwardPlan in
 * resolve-angle-carry-forward.mjs — a `blocked`/other/missing verdict means
 * an unsettled round whose dispositions carry no guarantee), is skipped,
 * never thrown — a stale/foreign/hand-edited/unsettled local artifact must
 * not block or poison the lookup. A non-ENOENT failure reading the ledger
 * DIRECTORY itself (permissions, I/O error, the path being a file, ...)
 * also returns `{ ambiguous: true }`, not an empty-history cache miss: only
 * an absent directory (ENOENT, the fresh-worktree/no-prior-round case) is
 * genuinely "no local history".
 */
export async function findJudgeDispositionForFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp, angle, onUnread }: LedgerLookup & { fp: string; angle?: string }): Promise<JudgeDisposition | null> {
  let matches: any[];
  try {
    const { dir, filenames } = await listLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot });
    matches = await collectLocalJudgeDispositionMatches({ dir, filenames, repo, pr, gate, fp, angle, onUnread });
  } catch {
    onUnread?.();
    // A non-ENOENT readdir failure (permissions, I/O error, the path being
    // a file, ...) means this lookup genuinely does not know whether a
    // prior local ledger disagrees with tier 3's rendered suffix — reuse
    // the { ambiguous: true } STOP shape below so resolveJudgeRejection
    // (close-gate-findings.mjs) fails closed here exactly as it already
    // does for an undecidable disagreement, instead of treating an unknown
    // directory as an empty one and falling through to a possibly-stale
    // tier-3 render.
    return { ambiguous: true };
  }
  if (matches.length === 0) return null;
  const same = (a: any, b: any) => a.disposition === b.disposition && (a.remedyKind ?? null) === (b.remedyKind ?? null);
  const allAgree = matches.every((m) => same(m, matches[0]));
  const timestamped = matches.filter((m) => m.loggedAtMs !== null);
  if (timestamped.length !== matches.length) {
    // At least one candidate ledger carries no usable loggedAt: "greatest" is
    // undecidable across the full set. Safe to proceed only when every
    // candidate already agrees on the disposition regardless of order.
    return allAgree ? { disposition: matches[0].disposition, rationale: matches[0].rationale, reason: matches[0].reason, ...(matches[0].remedyKind ? { remedyKind: matches[0].remedyKind } : {}), ...verdictHeadOf(matches) } : { ambiguous: true };
  }
  const maxLoggedAtMs = Math.max(...timestamped.map((m) => m.loggedAtMs));
  const winners = timestamped.filter((m) => m.loggedAtMs === maxLoggedAtMs);
  if (winners.length > 1 && !winners.every((m) => same(m, winners[0]))) {
    return { ambiguous: true }; // Tied on the greatest loggedAt, and those tied candidates disagree.
  }
  return { disposition: winners[0].disposition, rationale: winners[0].rationale, reason: winners[0].reason, ...(winners[0].remedyKind ? { remedyKind: winners[0].remedyKind } : {}), ...verdictHeadOf(winners) };
}

// GATE-EXEC-THREAD-DISPOSITION: the one prior-act test of the fixed-act close and of the coordinator's route to it. True when the newest
// ledger of `gate` that carries `fp` is a judge `act` code finding (no remedy kind) recorded at a head other than `headSha`, and the PR has
// a commit of its own after that head up to `headSha`. A merge of the base branch alone does not count; a rebase rewrites the PR commits, so
// it does. Throws when git cannot read the range. Both callers pass the gate whose round runs next. The close passes the angle's review head
// (the carried head for a carried angle) and also the current head; the coordinator route passes the current head.
export async function isStaleJudgeActFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp, onUnread }: LedgerLookup & { fp: string }) {
  const prior = await findJudgeDispositionForFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp, onUnread });
  if (!(prior && !prior.ambiguous && prior.disposition === "act" && !prior.remedyKind && prior.headSha && prior.headSha.toLowerCase() !== headSha.toLowerCase())) return false;
  // --first-parent keeps the count on the PR's own line: the commits a base merge brings in sit behind the second parent.
  const range = `${prior.headSha}..${headSha}`;
  const counted: any = await runGitCommand(["rev-list", "--count", "--no-merges", "--first-parent", "--end-of-options", range], { repoRoot, timeout: 30_000 } as Parameters<typeof runGitCommand>[1])
    .catch((error: Error) => ({ code: 1, stderr: error.message }));
  if (counted.code !== 0) {
    throw new Error(`cannot read the range ${range} (${counted.stderr.trim() || `exit ${counted.code}`}). Run \`git fetch origin ${prior.headSha} ${headSha}\`, then run the same close again.`);
  }
  return Number(counted.stdout.trim()) > 0;
}

export async function priorPreApprovalCodeAct({ headSha, fp, angle, severity, malformed, review, round, ...lookup }: Omit<LedgerLookup, "gate"> & { fp: string; angle?: string; severity?: string; malformed?: boolean; review?: { id?: unknown; body: string } | null; round: number }) {
  if (!angle || severity === "question" || malformed) return null;
  const headers: string[] = reviewHeaderMarkers(review?.body as string).map((header: { text: string }) => header.text);
  if (!review?.id || headers.length !== 1 || ![headers[0], `### Gate review: \`pre_approval_gate\`\n${headers[0]}`]
    .some((prefix) => review.body.startsWith(prefix))) return null;
  const prior = await findJudgeDispositionForFingerprint({ ...lookup, gate: "pre_approval_gate", headSha, fp, angle });
  const priorHead = normalizeFullHeadSha(prior?.headSha);
  return prior?.disposition === "act" && !prior.remedyKind && priorHead && priorHead !== headSha
    && headers[0] === buildReviewHeaderMarker({ gate: "pre_approval_gate", headSha: priorHead, round } as Parameters<typeof buildReviewHeaderMarker>[0])
    ? { headSha: priorHead, findings: prior.findings } : null;
}

/**
 * Resolve this gate round's number as the MAXIMUM of three
 * worktree-independent-first sources:
 *   (A) count of DISTINCT reviewed-head SHAs across this gate's own verdict
 *       surfaces (PR review bodies plus issue comments), UNIONED with the head
 *       being reviewed right now — so the poster computing the round BEFORE it
 *       posts and a later reader computing it AFTER agree on the same number,
 *       and a same-head rerun never advances it;
 *   (B) the highest round= on this gate's own posted review headers (the
 *       "gate-findings-review <gate>" marker, so rounds never mix across gates);
 *   (C) count of local <gate>-*.json findings-log files under tmpRoot.
 * (A) is primary and survives a fresh worktree/clone; (B) and (C) are
 * cross-checks that can only push the round number UP, never down.
 */
export async function resolveGateRound({ repo, pr, gate, headSha, reviews, issueComments, tmpRoot, repoRoot = process.cwd() }: Omit<LedgerLookup, "repoRoot"> & { reviews?: any[] | null; issueComments?: any[] | null; repoRoot?: string }) {
  const verdictHeadShas = new Set([String(headSha).toLowerCase()]);
  collectVerdictHeadShas(issueComments ?? [], gate, verdictHeadShas);
  collectVerdictHeadShas(reviews ?? [], gate, verdictHeadShas);
  const crossCheckRound = crossCheckRoundFromReviewBodies((reviews ?? []).map((r) => r.body), gate);
  // Source (C) reads the findings-log ledger dir, which is anchored at the MAIN
  // worktree. Default there so a gate running inside a linked worktree
  // still counts the centralized prior-round ledgers instead of an empty
  // worktree-local dir (which would silently drop this cross-check to 0). An
  // explicit tmpRoot (hermetic callers/tests) still wins.
  const effectiveTmpRoot = tmpRoot ?? resolveGateArtifactTmpRoot(repoRoot);
  const fallbackRound = await countLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot: effectiveTmpRoot, repoRoot });
  return Math.max(verdictHeadShas.size, crossCheckRound, fallbackRound, 1);
}

// ---------------------------------------------------------------------------
// Review threads with full first-comment bodies
// ---------------------------------------------------------------------------

// fetchAllReviewThreads excerpts each thread's
// first-comment body to a bounded length for cheap listing. Every decision
// made off a thread body (marker parsing, disposition, suppression) needs
// the UNTRUNCATED body, so join the listing with captureParsedReviewThreads'
// full first-comment text, keyed on the shared comment databaseId. The two
// are INDEPENDENT paginated GraphQL walks, so a thread present in one and
// absent from the other (created/cursor-shifted between them) must fail
// closed on a join miss rather than silently fall back to a possibly
// mid-marker-truncated excerpt. The excerpt is self-identifying (a trailing
// U+2026 is appended only when truncation actually occurred), so a join
// miss only fails when the listing body is ALSO over BODY_EXCERPT_MAX_CHARS
// and ends with that ellipsis — a short body legitimately ending in its own
// "…" never needed truncation and is already complete.
const BODY_EXCERPT_ELLIPSIS = "…";

// Only a non-empty string body is a usable join hit: a comment whose
// databaseId resolves but whose body is missing/empty must not blank a
// thread's real listing excerpt — "" would drop the thread out of marker
// parsing, disposition, and suppression with no signal at all, which is
// strictly worse than a join miss (falls through to the truncation check).
function buildFullBodyByCommentId(comments: any[]) {
  const map = new Map<string, string>();
  for (const comment of comments) {
    if (typeof comment?.databaseId === "string" && comment.databaseId.length > 0
      && typeof comment.body === "string" && comment.body.length > 0) {
      map.set(comment.databaseId, comment.body);
    }
  }
  return map;
}

function isTruncatedListingExcerpt(body: unknown) {
  return typeof body === "string" && body.length > BODY_EXCERPT_MAX_CHARS && body.endsWith(BODY_EXCERPT_ELLIPSIS);
}

export async function fetchThreadsWithFullBodies({ repo, pr }: Target, gh?: ThreadReadOptions) {
  const threads = await fetchAllReviewThreads({ repo, pr }, gh);
  const snapshot: any = await captureParsedReviewThreads({ repo, pr } as Parameters<typeof captureParsedReviewThreads>[0], gh as Parameters<typeof captureParsedReviewThreads>[1]);
  const fullBodyByCommentId = buildFullBodyByCommentId(snapshot.comments);
  const threadsWithFullBodies: ReviewThread[] = threads.map((thread) => {
    const joinId = thread.bodyCommentId ?? thread.commentId;
    if (joinId === null) {
      // No databaseId means the join key itself is unavailable for this
      // thread — it can never be found in fullBodyByCommentId no matter how
      // the two walks interleave, so treat this exactly like a join miss
      // rather than silently returning the (possibly truncated) excerpt.
      if (isTruncatedListingExcerpt(thread.body)) {
        throw new Error(`Could not resolve the full body for review thread ${thread.threadId}: the listing excerpt was truncated and the thread has no comment id to join the full body against.`);
      }
      return thread;
    }
    const fullBody = fullBodyByCommentId.get(String(joinId));
    if (fullBody !== undefined) return { ...thread, body: fullBody };
    if (isTruncatedListingExcerpt(thread.body)) {
      throw new Error(`Could not resolve the full body for review comment ${joinId}: the listing excerpt was truncated and the full-body join missed it.`);
    }
    return thread;
  });
  return { threads: threadsWithFullBodies, snapshot };
}
