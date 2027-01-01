#!/usr/bin/env node
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { isSameDefect } from "./_gate-finding-text.mts";
import { parseAllowedRefsCsv, parsePrNumber, requireTokenValue, shellQuote } from "../_cli-primitives.mts";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { listIssueComments } from "./post-gate-findings.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import {
  countUnresolvedGateAuthoredThreads,
  fetchThreadsWithFullBodies,
  findJudgeDispositionForFingerprint,
  isStaleJudgeActFingerprint,
  listPrReviews,
  normalizePriorItems,
  priorPreApprovalCodeAct,
  readGateFindingsLedger,
  resolveGateRound,
  type JudgeDisposition,
} from "./_round-ledger.mts";
import { commentDeferredFindings, isBelowInlineFloor } from "./_review-writes.mts";
import { escapeProse, fingerprintFinding, isDeferredAtRound } from "./_gate-finding-text.mts";
import { FINDING_MARKER_RE, collectFingerprints, filterTrustedRoundInputs, fixedActThreadMembers, parseFindingMarker, unreadableFindingMarkers } from "./_finding-markers.mts";
import { extractFindingSummary, parseRenderedJudgeDisposition } from "./_finding-rendering.mts";
import { assertReplyTargetFromSnapshot, replyAndMaybeResolve, validateReplyTarget } from "./_review-thread-mutations.mts";
import { resolveThread } from "@dev-loops/core/github/pr-writes";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { loadDevLoopConfigStrict, resolveGateConfig, resolveTrackerProvider } from "@dev-loops/core/config";
import { isOpenActItem, resolveFindingFile } from "@dev-loops/core/loop/gate-fanin";
import { provenanceConsistencyError } from "@dev-loops/core/loop/fanout-provenance";
import { gateRow, isLifecycleGate } from "@dev-loops/core/loop/gates";
import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { isDeltaBodyItem, isLowOnlyActItem } from "@dev-loops/core/loop/fixer-disposition";
import { parseGateReviewCommentBody, summarizeGateReviewCommentMarkers } from "@dev-loops/core/github/gate-verdict-comment";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
import { loadDraftFixDelivery } from "./verify-fixer-disposition.mts";
import { closedFingerprints, readOperatorFocusFile } from "../loop/_operator-focus.mts";
import { checkboxNeutralSha256, prBodySha256, readGateContext, readReleasedBodyDigest, readReviewedBodySha256 } from "./_gate-context-reader.mts";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { buildGateEmitPlanPath, buildPreApprovalVerificationPath } from "./_gate-artifact-paths.mts";
import { readSealed, writeSealed } from "./_gate-artifact-seal.mts";

const USAGE = `Usage: close-gate-findings.mjs --ledger <findings-log path> [--tmp-root <dir>] [--operator-focus-file <path>]
       close-gate-findings.mjs --verify-pre-approval --repo <owner/name> --pr <number> --head-sha <full sha> [--ledger <review findings-log path>] [--tmp-root <dir>]

Draft verification records a plan and lists the angles of outstanding prior
pre-approval acts when --ledger is omitted. With the sealed, settled review
ledger from that plan's current emission, it attempts the fixed-act close and reports unverified members
with their thread IDs, fingerprints, angles, reasons and recovery. No checkpoint
verdict is posted. --tmp-root locates the original pre-approval findings logs.

Run a closed gate round's THREAD DISPOSITION pass. This helper posts NO review of
its own: the round's single visible surface is the one PR review
upsert-checkpoint-verdict.mjs already posted (verdict-marker body + inline finding
comments). Its only other comment is ONE batched deferral comment per tool run
on a linked spec issue target (below; none on a PR target). Here, every unresolved gate-authored finding thread is reconciled
against the current round. A thread whose finding the judge disposed \`act\`
(current ledger first; on no match, the prior local ledgers, then the thread's
\`dev-loops:judge\` marker comment, or its rendered judge text for a comment of
an earlier version; an ambiguous result at either ledger tier, meaning
current-ledger duplicate-fingerprint entries that disagree or prior ledgers
that disagree, also skips) is never
selected, at any severity and round (ADR 0089): it gets no
stamp, no reply, no resolve, and no deferral entry, and stays open until an act
close resolves it. Five exceptions: (0) a thread
the fixed-act close resolves (fixedActClosed; on an inline draft_gate or pre_approval_gate ledger only a thread its priorItems records as addressed, and an unrecorded or not_addressed act thread gets a dispositionFailures entry with its recovery); (0b) once the draft_gate comment at the ledger head is converged to a fixed head, a thread whose markers are all accepted low or nit code findings of this ledger, covered by the delivered fixer act list and neither declined in its handoff nor deferred or rejected in --operator-focus-file, is closed with a reply naming that head (convergedActClosed, present only when above 0; pre_approval_gate reviews the fixed head); (1) a thread whose markers are all judge \`act\`
with remedyKind evidence_only is closed with an evidence-only reply (evidenceOnlyClosed); (2) a thread whose markers are all judge \`act\` with remedyKind pr_body is closed with a reply citing the PR-body change by its two digest prefixes (no commit) once the live PR body differs from the pr-body read whose digest the disposing ledger recorded (else the gate context's digest at each marker's verdict head), ignoring checkbox state (prBodyActClosed; an unchanged body, or a checkbox tick or untick alone, leaves it open; for a ledger with no recorded digest, a missing, unreadable or ambiguous context digest, a context rebuilt at the same head, a digest found only in a non-reviewed checkout or an unknown verdict head records body_read_unrecorded, as does a retained pr-body file that is missing, unreadable or does not match the recorded digest in any checkout; a failed live body read records body_read_failed, both in dispositionFailures); (3) a nit member
of a judge-deferred mixed cluster closes with the cluster rationale ("Closed at gate close"),
with no stamp and no filing. Otherwise only a thread whose every marker the judge
disposed \`defer\` is replied-to + resolved ("deferred at gate close"), whatever its
severity or round. Severity and round never defer a thread: the medium fix window
(default 3, set per gate via gates.<gate>.mediumFixWindow) is an
input to the judge, and an unjudged or ambiguous thread stays open. A question act
stands as defer (issue 3723) and closes through the deferral close; a question thread is also
closed here by the reject-close (ADR 0088) when the judge's own
disposition for that finding was \`reject\`, answered or not (resolved current-ledger-first, then a prior local findings-log
ledger for the same PR/gate, then the \`dev-loops:judge\` marker comment on the
thread's own posted comment as a last resort, with the rendered \`judge: reject\`
text as its fallback for a comment of an earlier version — see
resolveJudgeRejection). The closing reply cites the judge's rejection
rationale when known, or a generic on-the-merits note when only the
disposition token on the comment survived. A medium, low or nit defect thread the judge rejected
(same lookup) is closed the same way with no answer reply required; its reply
carries an Examined on merits rationale naming the summary and the judge
rationale (ADR 0144). A judge-rejected high is never closed here. This never stamps disposition=deferred and never
files the finding (a rejected finding is never fileable). Every
judge-deferred thread is filed to the deferral comment. The
round's FILEABLE deferrals (judge-deferred thread targets plus judge-deferred folded findings) go
as ONE batched comment on the linked spec issue (tracker.provider is github and
the PR has exactly one closing issue reference; with no closing reference, a lone \`Refs #N [slice: <id>]\` line names issue N). A PR target posts no comment:
a folded entry is recorded by its Details marker in the verdict-body group it renders under (Deferred, Rejected or Not judged; only thread and Deferred-group markers carry issue=<pr>),
a finding without a thread by its visible body entry and marker,
a stamped thread by its thread marker (issue=<pr>) plus resolving reply. This tool never creates an issue. A fingerprint the
target already lists is not appended again. A target that came from the closing
relationship is released after its comment when a Non-goals reopen line in the PR body names it
(a non-last slice): the PR body stops closing it (ADR 3892). A last slice keeps its closing
reference (ADR 4122; merge-pr records the findings on the release issue). The result carries
closingRelationship { issue, released, reason, recovery }. A FILED thread's marker is stamped
\`disposition=deferred issue=<n>\` (n = the target's number) before it is resolved, so
on a linked-issue target the deferral is never parked only in the thread marker and the ephemeral tmp
findings ledger (on a PR target a stamped thread's marker and resolving reply are the record). A contract-violating disposition=deferred stamp — on a thread the judge did not
dispose defer (a subagent bypass of
selectDispositionTargets/isDeferredAtRound), or missing its target number — is
detected and rejected before the pass runs.

Round number = the MAXIMUM of three worktree-independent-first sources:
  (A) count of DISTINCT reviewed-head SHAs across this gate's own verdict surfaces —
      PR review bodies (repos/.../pulls/.../reviews) plus issue comments
      (repos/.../issues/.../comments, the legacy verdict surface) — deduped and
      unioned with the ledger's own head so the same head counts once;
  (B) the highest round= recorded on this gate's own posted review headers (the
      "gate-findings-review <gate>" marker, so it can never mix rounds across gates);
  (C) count of local <gate>-*.json findings-log files under --tmp-root/gate-findings/....
(A) is primary and survives a fresh worktree/clone; (B) and (C) are cross-checks that
can only push the round number UP, never down, guarding against an undercount.

Required:
  --ledger <path>              Path to a write-gate-findings-log.mjs JSON ledger:
                                { repo, pr, gate, headSha, verdict, findings[] }
                                repo/pr/gate/headSha are derived from the ledger itself.
Optional:
  --tmp-root <path>            Root tmp directory for the local findings-log fallback
                                count. Omitted, it resolves to the MAIN worktree's tmp/
                                (the stable per-repo ledger location); an explicit path overrides.
  --allowed-refs <csv>         Explicit allowlist of issue/PR ids a disposition reply
                                body may cite (same shape/semantics as
                                reply-resolve-review-thread): the bare-#N comment-id
                                guard opens only for these ids (e.g. the PR's own
                                governing issue quoted in a deferred finding's
                                summary). Without it, un-whitelisted bare refs stay
                                fail-closed.
  --operator-focus-file <path> The GATE-EXEC-OPERATOR-FOCUS file of the round: the
                                converged close keeps the threads of the findings
                                it defers or rejects.

Output (stdout, JSON):
  { "ok": true, "repo": "...", "pr": 42, "gate": "...", "headSha": "...", "round": N,
    "deferredResolved": <threads the judge deferred, plus nit members of a judge-deferred cluster, reply+resolved this pass; 0 when none qualify>,
    "evidenceOnlyClosed": <threads whose every marker is a judge act with remedyKind evidence_only, reply+resolved with no stamp and no filing; 0 when none qualify>,
    "prBodyActClosed": <threads whose every marker is a judge act with remedyKind pr_body, reply+resolved with no stamp and no filing because the live PR body differs, checkbox state ignored, from the body recorded at the verdict head; 0 when none qualify>,
    "rejectClosed": <judge-rejected question threads and judge-rejected medium/low/nit defect threads reply+resolved this pass (ADR 0088, 0144); 0 when none qualify>,
    "convergedActClosed"?: <threads of accepted low code findings reply+resolved after the low-only converged post; present only when above 0>,
    "unresolvedGateThreadCount": <gate-authored threads still unresolved after the defer, reject-close, evidence-only, PR-body act, fixed-act and converged closes; the gate-close assertion (fetchDraftGateEvidence / ready-for-review) refuses ready-for-review while non-zero (#1585); folded findings (#2263) never create a thread, so they never enter this count>,
    "foldedFiled": <#2263: folded (below gates.<gate>.inlineSeverityFloor) non-nit findings the judge disposed defer, newly listed in the deferral comment this pass, from the ledger directly (they carry no thread of their own); on a PR target no comment is posted and it counts the folded entries recorded in the verdict body's Details block under any group (Deferred, Rejected or Not judged; only a Deferred-group marker carries issue=<pr>); a nit is never filed>,
    "followUpIssueNumber"?: <the deferral target number (the linked spec issue the comment goes to, or the PR itself, which gets no comment); present when the round had a fileable thread target OR a fileable folded finding>,
    "dispositionFailures"?: [ { "commentId": ..., "threadId": "...", "severity": "...", "angle": "...", "error": "..." } ] <present only when a gate thread holds a finding marker that cannot be read (severity null; --verify-pre-approval reports it here too), a target's reply could not be built/posted, or a PR-body act candidate's recorded or live PR body digest could not be read (body_read_unrecorded, body_read_failed), or git could not read the commit range after the act head (the error names the fetch recovery), or an inline round left an act thread unrecorded or not_addressed (the error names the recovery); that thread stays unresolved rather than deadlocking the batch (#1882)> }

${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, config load failure or gh failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

// Ledgers, findings and GitHub answers are parsed JSON; each field is checked where it is read.
type Json = any;
type Gh = NonNullable<Parameters<typeof runGhJson>[1]>;
type ReviewThread = Awaited<ReturnType<typeof fetchThreadsWithFullBodies>>["threads"][number];
type Marker = NonNullable<ReturnType<typeof parseFindingMarker>>;
type Lookup = { repo: string; pr: number; gate: string; headSha: string; tmpRoot?: string; repoRoot: string };
type Verdict = { head: string; digest: string | null };
type Judgement = JudgeDisposition & { verdicts?: Verdict[] };
type Failure = { commentId: unknown; threadId?: string; severity: string | null; angle: string | null; error: string };
type Member = { fp: string | null; angle: string | null };
type CloseResult = { [key: string]: unknown; ok: true; unresolvedGateThreadCount: number; convergedActClosed?: number; followUpIssueNumber?: number; closingRelationship?: unknown; dispositionFailures?: Failure[] };
type DispositionTarget = { threadId: string; commentId: number; severity: string; angle: string; fp: string; judgeDisposition: string; judgeReason: string | null; judgeRationale: string | null; body: string };
type MeritInput = { body?: unknown; judgeReason?: string | null; judgeRationale?: string | null };
type PassArgs = Lookup & { round: number; threads: ReviewThread[]; snapshot: Json; login: string; findings: Json[]; allowedRefs?: string[] };
type CloseTarget = Parameters<typeof replyAndMaybeResolve>[0] & { threadId: string };
type CloseOptions = { help?: boolean; ledgerPath?: string; tmpRoot?: string; allowedRefs: string[]; verifyPreApproval?: boolean; repo?: string; pr?: number; headSha?: string | null; operatorFocusFile?: string; findings?: Json[]; jq?: string; silent?: boolean; fields?: string };
type VerifyOptions = CloseOptions & { repo: string; pr: number; headSha: string };

// ---------------------------------------------------------------------------
// Disposition pass
// ---------------------------------------------------------------------------

// Scan every unresolved gate-authored thread for a disposition=deferred
// stamp that the judge never set (its cluster is not disposed `defer`) or that
// carries no linked deferral comment target number — the signature of a
// subagent bypassing the sanctioned pass via a direct gh api PATCH. Detected
// BEFORE the disposition pass runs, so it surfaces as a gate failure rather
// than a silent reply+resolve or a false clean-deferral count
// (GATE-EXEC-THREAD-DISPOSITION).
async function detectContractViolatingDeferredStamps(threads: ReviewThread[], login: string, findings: Json[], lookup: Lookup) {
  const violations: Json[] = [];
  for (const thread of threads) {
    // Only unresolved threads: a resolved thread may have been legitimately
    // deferred by a PRIOR gate, and the marker carries no cross-gate
    // provenance, so scanning resolved threads would false-positive across
    // gates with no recovery path. This catches the stamp-only bypass;
    // stampDeferredDisposition's own guard catches stamp+resolve on the
    // sanctioned path, and a raw gh-api bypass is a process violation no code
    // guard can mechanically prevent.
    if (thread.isResolved) continue;
    if (thread.author !== login) continue;
    const marker = parseFindingMarker(thread.body);
    if (!marker) continue;
    if (marker.disposition !== "deferred") continue;
    // Severity floor: a nit or high is never deferred, whatever the ledger says.
    // No ledger evidence (tmp wiped, other host) is not a violation: only a ledger that
    // contradicts the stamp is.
    const belowFloor = marker.severity === "nit" || marker.severity === "high";
    const notJudgeDeferred = belowFloor || await ledgerContradictsDeferral(marker.fp, thread.body, findings, lookup);
    const missingIssue = !Number.isInteger(marker.issue) || marker.issue! <= 0; // cast: the integer check comes first.
    if (notJudgeDeferred || missingIssue) {
      violations.push({
        threadId: thread.threadId,
        commentId: thread.commentId,
        severity: marker.severity,
        issue: marker.issue,
        reason: notJudgeDeferred ? "not-judge-deferred" : "missing-issue-link",
      });
    }
  }
  if (violations.length > 0) {
    const details = violations
      .map((v) => `thread ${v.threadId} (comment ${v.commentId}): severity=${v.severity} carries disposition=deferred, reason=${v.reason}${v.issue ? ` (issue=${v.issue})` : ""}`)
      .join("; ");
    throw new Error(`GATE-EXEC-THREAD-DISPOSITION violation: ${violations.length} gate-authored thread(s) carry a contract-violating disposition=deferred stamp (${details}). Only a cluster the judge disposed defer may be stamped deferred, whatever its severity or round, and every disposition=deferred stamp must link its deferral comment target number. Refuse to proceed with the disposition pass.`);
  }
}

const GATE_DEFERRED_REPLY_PREFIX = "Deferred at gate close (";
const GATE_REJECT_CLOSE_REPLY_PREFIX = "Closed at gate close (";

// Only ever called for a deferred target. Each
// reply is distinct by construction (fingerprint/severity/angle plus the
// window reason) and names the deferral comment on a linked-issue target, or the
// thread marker (issue=<pr>) on a PR target (GATE-EXEC-DEFERRAL-RECORD).
function dispositionMessage({ fp, severity, angle, round, repo, pr, issueNumber, body, judgeReason, judgeRationale }: MeritInput & { fp: string; severity: string; angle: string; round: number; repo: string; pr: number; issueNumber?: number }) {
  const meritRationale = buildMeritRationale({ body, judgeReason, judgeRationale });
  return `${GATE_DEFERRED_REPLY_PREFIX}round ${round}, fingerprint ${fp}, severity ${severity}, angle ${angle}): ${meritRationale} the judge deferred this finding as outside this PR's scope; ${issueNumber === pr ? `recorded in this thread's marker (issue=${pr}).` : `recorded in the deferral comment on https://github.com/${repo}/issues/${issueNumber}.`}`;
}


// A judge rationale as one reply sentence: prose-escaped, bare issue/PR ids neutralized, trailing periods and spaces stripped.
const rationaleProse = (text: string) => escapeProse(neutralizeBareIssuePrIds(text)).replace(/[.\s]+$/u, "");

export function buildMeritRationale({ body, judgeReason, judgeRationale }: MeritInput) {
  // Collapse any embedded double quote to a single quote: the summary is
  // wrapped in literal double quotes below and escapeProse does not escape
  // `"` (no injection risk — cosmetic only, avoids confusing nested quotes).
  const summary = escapeProse(extractFindingSummary(body)).replace(/"/g, "'");
  // The visible reason is the judge's own words, never a text derived from severity or round.
  const judgeText = [judgeReason, judgeRationale].find((t): t is string => typeof t === "string" && t.trim().length > 0);
  const reason = judgeText
    ? rationaleProse(judgeText.trim())
    : "the judge recorded no reason text for this disposition";
  return `Examined on merits: \"${summary}\" was reviewed against current scope and acceptance criteria; ${reason}.`;
}

// Every currently-unresolved gate-authored thread — newly posted this round
// or carried open from an earlier one — is reconciled against the CURRENT
// round, not the round recorded on its own marker.
//
// A thread whose finding the judge disposed `act` is never selected, whatever
// its severity and round (ADR 0089): the judge `act` overrides the medium fix
// window, so the thread stays open until the fixed-act, evidence-only or PR-body act
// close resolves it, or a judge rerun at the current head changes the
// disposition. It gets no stamp, reply, or resolve. The disposition comes
// from the current ledger first. On no current-ledger match, the prior local
// ledgers and then the thread's `dev-loops:judge` marker comment (its rendered
// text for a comment of an earlier version) decide (a posted finding is
// suppressed from later ledgers). An ambiguous
// prior-ledger result also skips the thread (fail closed).
//
// Fingerprints are not unique per ledger (two angles can share one), so the
// current-ledger tier keeps the thread open when any match is `act` OR the
// matches disagree (mixed or partly missing dispositions): an ambiguous
// current result fails closed, like the prior-ledger tier. Returns null when
// the current ledger has no match.
function currentLedgerActOrAmbiguous(findings: Json[], fp: string) {
  const currentMatches = findings.filter((f) => f && findingFingerprintMatches(f, fp));
  if (currentMatches.length === 0) return null;
  const dispositions = new Set(currentMatches.map((f) => (typeof f.judgeDisposition === "string" ? f.judgeDisposition.trim() : "")));
  return currentMatches.some(isOpenActItem) || dispositions.size > 1;
}

async function selectDispositionTargets(threads: ReviewThread[], login: string, findings: Json[] = [], lookup: Lookup = {} as Lookup) { // cast: every caller passes a lookup.
  const targets: DispositionTarget[] = [];
  for (const thread of threads) {
    if (thread.isResolved) continue;
    // Gate-authored is decided by AUTHOR IDENTITY (the authenticated `gh`
    // viewer's login), never by rendered marker text: a foreign comment can
    // quote the same marker shape, and this result gets PATCHed/resolved —
    // trusting marker text alone would be a forgery vector.
    if (thread.author !== login) continue;
    const marker = parseFindingMarker(thread.body);
    if (!marker) continue; // author matches, but carries no parseable finding marker
    // A high is never deferred (GATE-EXEC-THREAD-DISPOSITION), even if a ledger says defer.
    if (marker.severity === "high") continue;
    // Only a thread whose every marker the judge disposed `defer` is deferred, whatever
    // its severity or round. An act, rejected, unjudged or ambiguous thread is never selected.
    const judgement = await resolveThreadDisposition("defer", { fp: marker.fp, threadBody: thread.body, findings, ...lookup });
    if (!isDeferredAtRound(judgement?.disposition)) continue;
    // commentId is null whenever list-review-threads.mjs could not resolve a
    // finite databaseId for the thread's first comment. Reject it here (named
    // by threadId) rather than let it reach stampDeferredDisposition and
    // interpolate into `pulls/comments/null`.
    if (!Number.isInteger(thread.commentId) || thread.commentId! <= 0) { // cast: the integer check comes first.
      throw new Error(`Thread ${thread.threadId} carries a gate-authored finding marker selected for deferral but has no resolvable comment id (commentId=${JSON.stringify(thread.commentId)}); refuse to stamp/resolve it.`);
    }
    targets.push({
      threadId: thread.threadId,
      commentId: thread.commentId!, // cast: the integer check above refused a null id.
      severity: marker.severity,
      angle: marker.angle,
      fp: marker.fp,
      judgeDisposition: judgement!.disposition!, // cast (`disposition!` and each `judgement!` on this and the next two lines): isDeferredAtRound passed, so there is a defer judgement.
      judgeReason: judgement!.reason ?? null,
      judgeRationale: judgement!.rationale ?? null,
      body: thread.body,
    });
  }
  return targets;
}

// Stamp `disposition=deferred` onto the thread's line-1 marker before the
// resolve, distinguishing a deferred thread from one the fix loop resolved
// with a fixing commit. The already-stamped guard parses the marker's own
// `disposition` field, never a free-text body search, so a finding whose
// summary happens to quote that literal token is never mistaken for a stamp.
async function stampDeferredDisposition({ repo, commentId, judgeDisposition, issueNumber }: { repo: string; commentId: number; judgeDisposition: string; issueNumber?: number }, { env, ghCommand, runChild }: Gh) {
  const payload = await runGhJson(["api", `repos/${repo}/pulls/comments/${commentId}`], { env, ghCommand, runChild });
  // Trimmed to match parseReviewThreads' normalizeBody — the same
  // normalization selectDispositionTargets parsed thread.body through — so
  // this and that pass agree on whether `^` (FINDING_MARKER_RE is line-start
  // anchored) matches a marker preceded by leading whitespace.
  const body = typeof payload?.body === "string" ? payload.body.trim() : "";
  const marker = parseFindingMarker(body);
  if (!marker) {
    throw new Error(`Review comment ${commentId} was selected as a deferral target but no longer carries a parseable finding marker; refuse to resolve it unstamped.`);
  }
  // Defense-in-depth: validate that this severity/round/operator-visibility
  // actually clears the filing bar BEFORE stamping or skipping.
  // runDispositionPass only calls this for a FILEABLE target, so this should
  // never fire in normal flow; it catches a direct/manual bypass call, where
  // skipping silently would proceed straight to reply+resolve (GATE-EXEC-THREAD-DISPOSITION).
  if (!isDeferredAtRound(judgeDisposition)) {
    throw new Error(`Review comment ${commentId} carries no judge defer disposition (judgeDisposition=${judgeDisposition}); refuse to stamp or resolve a contract-violating disposition=deferred (GATE-EXEC-THREAD-DISPOSITION).`);
  }
  if (marker.disposition === "deferred") {
    // Already stamped (an idempotent retry) must link the SAME deferral comment
    // target this pass resolved for the round's batch; a mismatch fails closed
    // rather than silently leaving a stale/wrong link on the thread (GATE-EXEC-DEFERRAL-RECORD).
    if (marker.issue !== issueNumber) {
      throw new Error(`Review comment ${commentId} is already stamped disposition=deferred issue=${marker.issue} but this pass resolved deferral comment target ${issueNumber}; refuse to overwrite the existing link (GATE-EXEC-THREAD-DISPOSITION).`);
    }
    return;
  }
  // Every disposition=deferred stamp links a deferral comment target number — never
  // resolve a thread's deferral into the marker + ephemeral tmp ledger alone (GATE-EXEC-DEFERRAL-RECORD).
  if (!Number.isInteger(issueNumber) || issueNumber! <= 0) { // cast: the integer check comes first.
    throw new Error(`Review comment ${commentId} would be stamped disposition=deferred with no linked deferral comment target number; refuse (GATE-EXEC-THREAD-DISPOSITION).`);
  }
  const stamped = body.replace(FINDING_MARKER_RE, (m: string) => m.replace(/\s*-->$/, ` disposition=deferred issue=${issueNumber} -->`));
  await runGhJson(
    ["api", "-X", "PATCH", `repos/${repo}/pulls/comments/${commentId}`, "-f", `body=${stamped}`],
    { env, ghCommand, runChild },
  );
}

// `snapshot` is the full-body review-thread snapshot the caller already
// fetched alongside `threads` (fetchThreadsWithFullBodies) — reused as the
// reply-target validation snapshot rather than re-fetched. `foldedEntries`
// are the folded findings that clear the filing bar
// (selectFoldedFileableEntries); on a linked spec issue target they share the
// round's batched deferral comment with the fileable thread targets (a PR
// target posts no comment).
async function runDispositionPass({ repo, pr, gate, headSha, tmpRoot, repoRoot, round, threads, snapshot, login, findings = [], foldedEntries = [], trackerProvider, allowedRefs = [] }: PassArgs & { foldedEntries?: ReturnType<typeof selectFoldedFileableEntries>; trackerProvider: string | null },{ env, ghCommand, runChild }: Gh) {
  // GATE-EXEC-THREAD-DISPOSITION: Before stamping, detect any contract-violating disposition=deferred
  // stamps already present on gate-authored threads (a subagent bypass).
  await detectContractViolatingDeferredStamps(threads, login, findings, { repo, pr, gate, headSha, tmpRoot, repoRoot });
  const targets = await selectDispositionTargets(threads, login, findings, { repo, pr, gate, headSha, tmpRoot, repoRoot });
  // Every target is a judge-deferred thread. Every non-nit target is recorded on the
  // deferral comment target and stamped disposition=deferred; a nit is the one no-stamp thread.
  // A nit member of a deferred mixed cluster is never stamped or filed (GATE-EXEC-THREAD-DISPOSITION); it is resolved with the cluster rationale.
  const nitTargets = targets.filter((target) => isDeferredAtRound(target.judgeDisposition) && target.severity === "nit");
  const fileableTargets = targets.filter((target) => isDeferredAtRound(target.judgeDisposition) && target.severity !== "nit");

  // Build (and thereby validate) every reply BEFORE any mutating GitHub call:
  // a throw after the PATCH/comment would leave a target stamped-but-unresolved
  // and deadlock every retry. A target whose reply cannot be built (or whose
  // GitHub call later fails) is recorded in dispositionFailures and stays
  // unresolved — blocking gate-close for that thread alone, not the rest of the
  // batch (GATE-EXEC-THREAD-DISPOSITION).
  const dispositionFailures: Failure[] = [];
  const recordFailure = (target: DispositionTarget, err: unknown) => {
    dispositionFailures.push({
      commentId: target.commentId,
      threadId: target.threadId,
      severity: target.severity,
      angle: target.angle,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  // Partition off any fileable target whose merit rationale cannot be built —
  // BEFORE the deferral comment, so an unresolvable target is never recorded
  // on a target it can never be replied against (GATE-EXEC-THREAD-DISPOSITION).
  const buildableFileable = [];
  for (const target of fileableTargets) {
    try {
      buildMeritRationale({ body: target.body, judgeReason: target.judgeReason, judgeRationale: target.judgeRationale });
      buildableFileable.push(target);
    } catch (err) {
      recordFailure(target, err);
    }
  }

  // ONE batched comment per round on a linked spec issue target (a PR target
  // posts no comment), posted BEFORE any stamp/resolve so a crash never
  // resolves a thread whose deferral was not recorded. A fingerprint the
  // target already lists is not appended again, so a retry is idempotent.
  // No issue is ever created (GATE-EXEC-DEFERRAL-RECORD).
  const entries = [
    ...buildableFileable.map((target) => ({
      fingerprint: target.fp,
      severity: target.severity,
      angle: target.angle,
      refUrl: `https://github.com/${repo}/pull/${pr}#discussion_r${target.commentId}`,
    })),
    ...foldedEntries,
  ];
  let issueNumber;
  let closingRelationship;
  let foldedFiled = 0;
  if (entries.length > 0) {
    const posted = await commentDeferredFindings(
      { repo, pr, entries, trackerProvider },
      { env, ghCommand, run: runChild },
    );
    issueNumber = posted.issueNumber;
    closingRelationship = posted.closingRelationship;
    foldedFiled = foldedEntries.filter((entry: Json) => posted.appendedFingerprints.has(entry.fingerprint)).length;
  }

  let deferredResolved = 0;
  // The message is built first, so a per-target failure never lands a stamp
  // without its reply.
  for (const target of buildableFileable) {
    try {
      const message = dispositionMessage({ fp: target.fp, severity: target.severity, angle: target.angle, round, repo, pr, issueNumber, body: target.body, judgeReason: target.judgeReason, judgeRationale: target.judgeRationale });
      await stampDeferredDisposition({ repo, commentId: target.commentId, judgeDisposition: target.judgeDisposition, issueNumber }, { env, ghCommand, runChild });
      await replyAndMaybeResolve(
        // cast: replyAndMaybeResolve has no types yet and infers `never[]` from its default.
        { repo, pr, commentId: target.commentId, threadId: target.threadId, body: message, resolve: true, validatedSnapshot: snapshot, allowedRefs: allowedRefs as never[] },
        { env, ghCommand, runChild } as never, // cast: that runtime type omits `runChild`, which it has no type for yet.
      );
      deferredResolved += 1;
    } catch (err) {
      recordFailure(target, err);
    }
  }
  for (const target of nitTargets) {
    try {
      const message = `${GATE_REJECT_CLOSE_REPLY_PREFIX}round ${round}, fingerprint ${target.fp}, severity nit, angle ${target.angle}): ${buildMeritRationale({ body: target.body, judgeReason: target.judgeReason, judgeRationale: target.judgeRationale })} A nit is never deferred or filed, so this thread closes with the cluster rationale.`;
      await replyAndMaybeResolve(
        { repo, pr, commentId: target.commentId, threadId: target.threadId, body: message, resolve: true, validatedSnapshot: snapshot, allowedRefs: allowedRefs as never[] },
        { env, ghCommand, runChild } as never, // casts (this `as never` and `allowedRefs as never[]` above): replyAndMaybeResolve has no types yet, infers `never[]` from its default, and its runtime type omits `runChild`.
      );
      deferredResolved += 1;
    } catch (err) {
      recordFailure(target, err);
    }
  }
  const result: { deferredResolved: number; foldedFiled: number; followUpIssueNumber?: number; closingRelationship?: unknown; dispositionFailures?: Failure[] } = { deferredResolved, foldedFiled };
  if (issueNumber !== undefined) result.followUpIssueNumber = issueNumber;
  if (closingRelationship !== undefined) result.closingRelationship = closingRelationship;
  if (dispositionFailures.length > 0) result.dispositionFailures = dispositionFailures;
  return result;
}

// ---------------------------------------------------------------------------
// Reject-close pass: a judge-rejected `question` (ADR 0088 as amended) or a
// judge-rejected medium, low or nit defect thread (ADR 0144)
// ---------------------------------------------------------------------------
//
// A judge-deferred `question` thread (an act coerced to defer, issue 3723) is selected by
// selectDispositionTargets above and closes through the deferral close. A question the judge
// REJECTED (so it never entered the fixer's act list — GATE-EXEC-ACT-LIST-SCOPE,
// out of scope to change) has no deferral to close through: without this pass
// unresolvedGateThreadCount could never reach 0. This pass closes that case,
// answered or not, and, per ADR 0144, a medium, low or nit defect thread whose
// every marker resolves to reject (a high is never reject-closed). A question
// the judge did NOT reject is untouched and keeps blocking.

function isRejectClosableSeverity(severity: string) {
  return severity === "medium" || severity === "low" || severity === "nit";
}

function findingFingerprintMatches(finding: Json, fp: string) {
  try {
    return fingerprintFinding(finding) === fp;
  } catch {
    return false; // A malformed finding (no usable summary) can never fingerprint-match.
  }
}

// Tiered judge-disposition/rationale lookup for a reject-close candidate's
// fingerprint: (1) the CURRENT round's own ledger findings (cheapest, already
// in memory); (2) a PRIOR round's local findings-log ledger file for the SAME
// repo/pr/gate (findJudgeDispositionForFingerprint, _round-ledger.mjs
// — the judge may have rejected the finding several rounds ago); (3) the
// `dev-loops:judge` marker comment on the thread's own posted comment, or its
// rendered text (parseRenderedJudgeDisposition) for a comment of an earlier
// version, which survives a fresh worktree/clone with no local ledger history
// but carries no rationale text.
// Every tier is tried in this order because judgeRationale — needed for the
// closing reply's citation — lives ONLY in the ledger, never in the posted
// comment; tier 3 alone would always find the disposition but never the
// rationale.
//
// Tier 1 STOPS (returns null, never falls through to tier 2/3) the moment the
// CURRENT ledger has ANY finding matching this fingerprint, whether or not
// that finding carries a usable judgeDisposition: a missing/empty/ambiguous
// disposition on a fingerprint the current round already knows about is not
// a cache miss, and letting an older ledger or a stale rendered suffix
// resolve it would violate tier-1 precedence (ADR 0088). Tier 2/3 are only
// ever reached when the current ledger has NO match for the fingerprint at
// all.
//
// Tier 2 (findJudgeDispositionForFingerprint) returns a distinct
// `{ ambiguous: true }` shape when prior ledgers disagree with no decidable
// winner (a tie on the greatest loggedAt, or a disagreement with no usable
// loggedAt at all) — that is a STOP, never a tier-3 fallthrough (ADR 0088): a
// stale render-time ` — judge: reject` suffix (tier 3) is only a snapshot of
// whatever the finding's FIRST posting recorded, and letting it win on an
// ambiguity tier 2 already flagged would reject-close a thread that this
// pass cannot actually resolve on the merits. A plain `null` (no matching
// prior ledger at all) is a genuine cache miss and still falls through.
async function resolveJudgeRejection({ fp, threadBody, findings, repo, pr, gate, headSha, tmpRoot, repoRoot, allowRendered = true, currentBodySha256 = null }: Lookup & { fp: string; threadBody: string; findings: Json[]; allowRendered?: boolean; currentBodySha256?: string | null }): Promise<Judgement | null> {
  // Fingerprint match FIRST, independent of whether judgeDisposition is
  // present — a current-ledger finding this round already knows about (by
  // fingerprint) is never a tier-2/3 cache miss, even when the judge hasn't
  // disposed it yet (or its disposition field is malformed/empty). Filtering
  // on a non-empty judgeDisposition in the SAME pass as the fingerprint match
  // (the prior shape) made an undisposed current-ledger finding invisible to
  // `currentMatches`, so it fell through to a PRIOR round's ledger or the
  // rendered `judge: reject` suffix — stale evidence, and a violation of
  // tier-1 precedence / the no-resolution-without-a-recorded-disposition
  // rule (ADR 0088).
  const currentMatches = findings.filter((f) => f && findingFingerprintMatches(f, fp));
  if (currentMatches.length > 0) {
    // fingerprintFinding hashes only files[0] + the normalized summary, and
    // the ledger does not dedupe by fingerprint — two angles can share one
    // fingerprint with different judge dispositions in the SAME ledger.
    // findings.find() would pick whichever comes first in array order,
    // fail open on ng:0 for one of the two, and disagree with tier 2's own
    // `{ ambiguous: true }` stop on the identical case. Collect every
    // disposition (missing/empty normalized to "") and stop — fail closed,
    // never fall through to tier 2/3 — when ANY match lacks a disposition or
    // when the present dispositions disagree.
    const dispositions = currentMatches.map((f) =>
      typeof f.judgeDisposition === "string" ? f.judgeDisposition.trim() : "",
    );
    if (dispositions.some((d) => d.length === 0)) return null;
    if (new Set(dispositions).size > 1) return null;
    const current = currentMatches[0];
    const rationale = typeof current.judgeRationale === "string" && current.judgeRationale.trim().length > 0
      ? current.judgeRationale.trim()
      : null;
    const reason = typeof current.judgeReason === "string" && current.judgeReason.trim().length > 0 ? current.judgeReason.trim() : null;
    const remedyKind = ["evidence_only", "pr_body"].find((kind) => currentMatches.every((f) => f.remedyKind === kind)) ?? null;
    return { disposition: dispositions[0], rationale, reason, headSha, ...(currentBodySha256 ? { bodySha256: currentBodySha256 } : {}), ...(remedyKind ? { remedyKind } : {}) };
  }
  const prior = await findJudgeDispositionForFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp });
  if (prior?.ambiguous) return null;
  if (prior) return prior;
  // The rendered suffix ends the line that carries the reviewer's untrusted summary, so it never authorizes a defer (ledger evidence only).
  if (!allowRendered) return null;
  // The marker carries the disposition; a comment of an earlier version holds it only in its rendered text.
  const rendered = parseFindingMarker(threadBody)?.judge ?? parseRenderedJudgeDisposition(threadBody);
  return rendered ? { disposition: rendered, rationale: null, reason: null } : null;
}

// The single ownership rule the defer and reject passes read: a thread is owned by a judge
// disposition only when EVERY finding marker on its root (a merged inline comment carries one
// per member) resolves to it. Returns the primary marker's judgement (it supplies the closing
// rationale), else null so the thread stays open.
async function resolveThreadDisposition(wanted: string, { fp, threadBody, remedyKind = "evidence_only", ...rest }: Lookup & { fp: string; threadBody: string; findings: Json[]; remedyKind?: string; currentBodySha256?: string | null }): Promise<(Judgement & { verdicts: Verdict[] }) | null> {
  const fps = new Set([fp]);
  collectFingerprints(threadBody, fps);
  let primary: Judgement | null = null;
  const verdicts = new Map<string, Verdict>(); // One entry per distinct head and ledger-recorded digest.
  for (const memberFp of fps) {
    // The rendered header suffix (tier 3) carries only the primary's disposition, so a
    // non-primary member never reads it: with no ledger evidence the thread stays open.
    const judgement = await resolveJudgeRejection({ fp: memberFp, threadBody: memberFp === fp ? threadBody : "", allowRendered: wanted !== "defer", ...rest });
    if (judgement?.disposition !== wanted) return null;
    // An act owns a closing thread only as the wanted remedy (evidence-only by default); any open act keeps the thread open.
    if (wanted === "act" && judgement.remedyKind !== remedyKind) return null;
    // An empty head marks a marker with no recorded verdict head; a null digest marks a ledger that recorded none.
    verdicts.set(`${judgement.headSha ?? ""} ${judgement.bodySha256 ?? ""}`, { head: judgement.headSha ?? "", digest: judgement.bodySha256 ?? null });
    primary ??= judgement;
  }
  return primary && { ...primary, verdicts: [...verdicts.values()] };
}

// True when ledger evidence for any marker on the thread carries a disposition other than defer.
async function ledgerContradictsDeferral(fp: string, threadBody: string, findings: Json[], lookup: Lookup) {
  const fps = new Set([fp]);
  collectFingerprints(threadBody, fps);
  for (const memberFp of fps) {
    // The current ledger is authoritative: a match that is unjudged or not uniformly defer contradicts the stamp.
    const currentDispositions = findings.filter((f) => f && findingFingerprintMatches(f, memberFp)).map((f) => (typeof f.judgeDisposition === "string" ? f.judgeDisposition.trim() : ""));
    if (currentDispositions.length > 0 && currentDispositions.some((d) => d !== "defer")) return true;
    const judgement = await resolveJudgeRejection({ fp: memberFp, threadBody: "", allowRendered: false, findings, ...lookup });
    if (judgement && judgement.disposition !== "defer") return true;
  }
  return false;
}

const resolveThreadRejection = (args: Parameters<typeof resolveThreadDisposition>[1]) => resolveThreadDisposition("reject", args);

const NO_EVIDENCE_ONLY_RATIONALE_TEXT = "the judge recorded no rationale text for this evidence-only remedy";

// One close loop for the close passes below: select(thread, marker) returns the evidence to close with (falsy leaves the thread open),
// message(marker, summary, evidence, thread) builds the reply (null leaves the thread open), and label names the pass in a commentId failure.
// summary() throws on a body with no parseable summary, so a message calls it when its reply quotes it or its close requires one.
async function runActClosePass<E>(
  { label, repo, pr, threads, snapshot, login, allowedRefs = [], close = replyAndMaybeResolve }: { label: string; repo: string; pr: number; threads: ReviewThread[]; snapshot: Json; login: string; allowedRefs?: string[]; close?: (target: CloseTarget, runtime: Gh) => Promise<unknown> },
  { env, ghCommand, runChild }: Gh,
  select: (thread: ReviewThread, marker: Marker) => E | Promise<E>,
  message: (marker: Marker, summary: () => string, evidence: NonNullable<E>, thread: ReviewThread) => string | null | Promise<string | null>,
) {
  let closed = 0;
  const dispositionFailures: Failure[] = [];
  for (const thread of threads) {
    if (thread.isResolved || thread.author !== login) continue;
    const marker = parseFindingMarker(thread.body);
    if (!marker) continue;
    const failure = (error: unknown) => dispositionFailures.push({ commentId: thread.commentId, threadId: thread.threadId, severity: marker.severity, angle: marker.angle, error: error instanceof Error ? error.message : String(error) });
    try {
      const evidence = await select(thread, marker);
      if (!evidence) continue;
      if (!Number.isInteger(thread.commentId) || thread.commentId! <= 0) { // cast: the integer check comes first.
        failure(`${label} thread ${thread.threadId} has no valid root commentId (${String(thread.commentId)}); left open`);
        continue;
      }
      const summary = () => escapeProse(extractFindingSummary(thread.body)).replace(/"/g, "'");
      const body = await message(marker, summary, evidence, thread);
      if (body === null) continue;
      await close(
        // cast: replyAndMaybeResolve has no types yet and infers `null` and `never[]` from its defaults.
        { repo, pr, commentId: thread.commentId!, threadId: thread.threadId, body, resolve: true, validatedSnapshot: snapshot, allowedRefs: allowedRefs as never[] },
        { env, ghCommand, runChild },
      );
      closed += 1;
    } catch (err) {
      failure(err);
    }
  }
  return { closed, dispositionFailures };
}

// Evidence-only act close (GATE-EXEC-THREAD-DISPOSITION): a gate-authored thread whose every
// marker the judge disposed `act` with remedyKind evidence_only never reaches the fixer (isOpenActItem),
// so this pass replies and resolves it with no stamp and no filing.
async function runEvidenceOnlyClosePass({ repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, allowedRefs = [] }: PassArgs, gh: Gh) {
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "evidence-only act", repo, pr, threads, snapshot, login, allowedRefs },
    gh,
    (thread, marker) => resolveThreadDisposition("act", { fp: marker.fp, threadBody: thread.body, findings, repo, pr, gate, headSha, tmpRoot, repoRoot }),
    (marker, summary, judgement) => {
      const rationale = rationaleProse(judgement.rationale ?? NO_EVIDENCE_ONLY_RATIONALE_TEXT);
      return `${GATE_REJECT_CLOSE_REPLY_PREFIX}round ${round}, fingerprint ${marker.fp}, severity ${marker.severity}, angle ${marker.angle}): Examined on merits: "${summary()}" was accepted by the judge with an evidence-only remedy, so no file change applies — ${rationale}.`;
    },
  );
  return { evidenceOnlyClosed: closed, dispositionFailures };
}

// Fixed act close (GATE-EXEC-THREAD-DISPOSITION): the full-phase fix pass posts no reply and resolves no thread, so a
// later round that judged the fix closes the thread of a judge-act code finding it does not raise again. Only a settled round
// (verdict clean or findings_present) that reviewed the thread's angle fresh or carried it clean counts, and only prior-ledger act evidence whose
// head differs from the angle's review head and from the current head, with a PR commit of its own after it up to each (a base merge alone does not count). A marker the current ledger still
// carries stays with the fixer, and the two remedy kinds above keep their own passes.
// An inline draft_gate or pre_approval_gate round has no provenance: it closes a thread only on its own `addressed` record in priorItems,
// with the posted inline clean verdict at this head, and names the recovery for an act thread it has not recorded as addressed.
// An act thread of an inline round stays open with no `dispositionFailures` entry only in these cases: the inline ledger verdict
// is not `clean`; the operator focus file (`closed`) defers or rejects every one of its findings; the earlier local ledgers
// of this gate do not record every finding of the thread as a judge `act` with no `remedyKind`
// at one head other than this head (an entry is missing or ambiguous, or has another disposition or a `remedyKind`);
// or the thread is recorded as `addressed` and either the newest trusted verdict comment of this gate at this head is not
// a clean inline one (a converged comment does not count) or no commit of the pull request follows the act head.
async function runFixedActClosePass({ repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, verdict, provenance, executionMode, priorItems, records, closed: operatorClosed, allowedRefs = [] }: PassArgs & { verdict: string; provenance: Json; executionMode: unknown; priorItems: ReturnType<typeof normalizePriorItems>; records: Json[]; closed: Set<string> }, gh: Gh) {
  const inline = executionMode === "inline_single_agent" && isLifecycleGate(gate);
  if (verdict !== "clean" && (inline || verdict !== "findings_present")) return { fixedActClosed: 0, dispositionFailures: [] };
  // Reviews carry submitted_at only; the newest comment of this gate at this full head wins.
  const posted: Json | null | undefined = inline
    ? (summarizeGateReviewCommentMarkers(records.map((r) => ({ ...r, updated_at: r.updated_at ?? r.submitted_at })), { headSha }) as Json)[gate]
    : null;
  const inlinePosted = posted?.verdict === "clean" && posted.contractComplete && posted.executionMode === "inline_single_agent" && !posted.convergedFromHeadSha;
  const FIXER_ORDER = `emit a full-phase fixer order with \`scripts/loop/emit-fixer-work-order.mjs --phase full --harness <claude|pi|codex> --repo ${repo} --pr ${pr} --head-sha ${headSha} --threads-file <capture>\` for this thread (capture it with \`scripts/github/capture-review-threads.mjs --repo ${repo} --pr ${pr} --unresolved --bodies\`), push, and run the next gate round`;
  const selectInline = async (thread: ReviewThread, marker: Marker) => {
    const members = fixedActThreadMembers(thread.body, marker);
    // `!`: a member with no fingerprint is malformed, and the first test returns for it.
    if (members.some((m) => m.malformed) || members.every((m) => operatorClosed.has(m.fp!))) return false;
    // Only a thread whose every marker an earlier head accepted as a code act is this pass's to close or to report.
    for (const { fp } of members) {
      const prior = await findJudgeDispositionForFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp: fp! });
      if (prior?.disposition !== "act" || prior.remedyKind || !prior.headSha || prior.headSha.toLowerCase() === headSha) return false;
    }
    const record = priorItems.find((item) => item.id === thread.threadId);
    if (record?.status === "not_addressed" || members.some((m) => findings.some((f) => f && findingFingerprintMatches(f, m.fp!)))) {
      throw new Error(`act thread ${thread.threadId} is not fixed at head ${headSha}. Recovery: ${FIXER_ORDER}.`);
    }
    if (record?.status !== "addressed" || !record.evidence) {
      throw new Error(`the inline round at head ${headSha} has no record for act thread ${thread.threadId}. Recovery: run the gate round again at this head, so that the reviewer checks the thread; if the builder refuses it with round_cap_reached, ${FIXER_ORDER}.`);
    }
    if (!inlinePosted) return false;
    for (const { fp } of members) {
      if (!(await isStaleJudgeActFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp: fp! }))) return false;
    }
    return `the inline round at head ${headSha} did not raise it again and recorded it as addressed: ${rationaleProse(record.evidence)}.`;
  };
  // Review head per angle: the current head for a fresh angle, carriedFromHead for an angle carried clean (ADR 3852).
  const reviewHeads = new Map<string, string>();
  for (const e of Array.isArray(provenance?.perAngle) ? provenance.perAngle : []) {
    if (!e || typeof e.angle !== "string") continue;
    if (e.carriedFromHead === undefined) reviewHeads.set(e.angle, headSha);
    else if (!reviewHeads.has(e.angle) && e.carriedVerdict === "clean" && typeof e.carriedFromHead === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(e.carriedFromHead)) reviewHeads.set(e.angle, e.carriedFromHead);
  }
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "fixed act", repo, pr, threads, snapshot, login, allowedRefs },
    gh,
    inline ? selectInline : async (thread, marker) => {
      const primaryHead = reviewHeads.get(marker.angle);
      if (!primaryHead) return false;
      // Each member is checked against its own angle's review head (a merged thread can mix fresh and carried angles).
      for (const { fp: memberFp, angle, malformed } of fixedActThreadMembers(thread.body, marker)) {
        if (malformed) return false;
        const reviewHead = reviewHeads.get(angle);
        if (!reviewHead) return false;
        if (findings.some((f) => f && findingFingerprintMatches(f, memberFp))) return false;
        if (!(await isStaleJudgeActFingerprint({ repo, pr, gate, headSha: reviewHead, tmpRoot, repoRoot, fp: memberFp }))) return false;
        // A carried angle also needs the act evidence to sit at a head other than the current one, so a same-head act ledger keeps the thread open.
        if (!(await isStaleJudgeActFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp: memberFp }))) return false;
      }
      return `the round at head ${primaryHead} did not raise it again.`;
    },
    (marker, summary, outcome) => `${GATE_REJECT_CLOSE_REPLY_PREFIX}round ${round}, fingerprint ${marker.fp}, severity ${marker.severity}, angle ${marker.angle}): Examined on merits: "${summary()}" was accepted by the judge in an earlier round, the head moved, and ${outcome}`,
  );
  return { fixedActClosed: closed, dispositionFailures };
}

// Low-only draft exit close (GATE-EXEC-THREAD-DISPOSITION, GATE-EXEC-NO-DEAD-END): once the draft_gate comment at the ledger head is converged to a
// fixed head, a gate thread whose every marker is an accepted low or nit code finding of this ledger closes; any other thread keeps its own close rule.
// `closed` holds the operator-deferred and rejected fingerprints. The delivered handoff names the declined ones; a round without a fixer delivery
// (a body-only post) closes no code thread.
async function runConvergedActClosePass({ repo, pr, gate, headSha, round, threads, snapshot, login, findings, records, closed: operatorClosed, repoRoot, allowedRefs = [] }: Omit<PassArgs, "tmpRoot"> & { records: Json[]; closed: Set<string> }, gh: Gh) {
  if (gate !== "draft_gate") return { convergedActClosed: 0, dispositionFailures: [] };
  const fixed = records.map((record) => parseGateReviewCommentBody(record.body))
    .find((parsed) => parsed?.gate === gate && parsed.headSha === headSha && parsed.verdict === "clean" && parsed.converged?.fixerCommit)?.converged!.fixerCommit; // cast: `find` matched a parsed with a fixer commit.
  if (!fixed || fixed === headSha) return { convergedActClosed: 0, dispositionFailures: [] };
  const accepted = (fp: string) => {
    const matches = findings.filter((f) => f && findingFingerprintMatches(f, fp));
    return !operatorClosed.has(fp) && matches.length > 0 && matches.every((f) => isOpenActItem(f) && !isDeltaBodyItem(f) && isLowOnlyActItem(f));
  };
  let delivery: ReturnType<typeof loadDraftFixDelivery> | null = null;
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "converged act", repo, pr, threads, snapshot, login, allowedRefs },
    gh,
    async (thread, marker) => {
      const members = fixedActThreadMembers(thread.body, marker);
      if (!members.every((m) => !m.malformed && accepted(m.fp))) return false;
      delivery ??= loadDraftFixDelivery({ repo, pr, reviewedHeadSha: headSha, fixedHeadSha: fixed }, { repoRoot, runtime: gh });
      const { covered, declined } = await delivery;
      return members.every((m) => covered.has(m.fp) && !declined.has(m.fp));
    },
    (marker, summary) => `${GATE_REJECT_CLOSE_REPLY_PREFIX}round ${round}, fingerprint ${marker.fp}, severity ${marker.severity}, angle ${marker.angle}): Examined on merits: "${summary()}" was accepted by the judge as a low or nit finding, and the fixer delivered a fix at head ${fixed}. No reviewer checked this fix yet; pre_approval_gate reviews the fixed head.`,
  );
  return { convergedActClosed: closed, dispositionFailures };
}

const VERIFICATION_RECOVERY = {
  prior_act_unverified: "Recover the settled pre-approval code-act ledger for this member and rerun gate coordination.",
  angle_not_reviewed: "Run the scoped review for this angle at the current head and rerun the close.",
  finding_recurred: "Address the recurring finding, obtain clean draft evidence at the updated head and rerun verification.",
  head_changed: "Rerun gate coordination and verification at the new head or PR body.",
  close_failed: "Check the disposition failure and rerun the close with current evidence.",
  thread_changed: "Plan a new verification round for the current review threads.",
};

// The failure entry of an open gate thread that holds an unreadable finding marker, else null. `rerun` is the command of this pass.
function unreadableFailure(thread: { isResolved?: boolean; author?: string | null; body?: unknown; commentId?: unknown; threadId?: string }, login: string, rerun: string, beforeRerun = ""): Failure | null {
  const unreadable = thread.isResolved || thread.author !== login ? [] : unreadableFindingMarkers(thread.body);
  if (unreadable.length === 0) return null;
  return {
    commentId: thread.commentId, threadId: thread.threadId, severity: null, angle: unreadable[0].angle,
    error: `review comment ${thread.commentId} holds a finding marker that cannot be read (fingerprint ${unreadable.map((m) => m.fp ?? "unknown").join(", ")}), so its finding does not count as closed. Recovery: correct that marker line in the comment on GitHub, ${beforeRerun}then run \`close-gate-findings.mjs ${rerun}\` again.`,
  };
}

async function readVerificationEvidence(target: { repo: string; pr: number; headSha: string }, ledger: Json, repoRoot: string) {
  const error = "Run a fresh verification round with write-gate-context --verify-pre-approval and supply its current review ledger.";
  const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(target));
  const dispatchPath = path.resolve(repoRoot, buildGateEmitPlanPath({ ...target, gate: "review" }));
  const [receipt, dispatch] = await Promise.all([readSealed(receiptPath, { requireSeal: true }), readFile(dispatchPath, "utf8")])
    .then((texts) => texts.map((text): Json => JSON.parse(text)))
    .catch((cause) => { throw new Error(error, { cause }); });
  const matches = (artifact: Json) => artifact?.repo === target.repo && artifact.pr === target.pr && artifact.headSha === target.headSha;
  // The dispatch plan's pr may be a non-canonical numeric string, so this check alone compares by numeric value.
  const dispatchMatches = (artifact: Json) => artifact?.repo === target.repo && Number(artifact.pr) === target.pr && artifact.headSha === target.headSha;
  if (!matches(receipt) || !dispatchMatches(dispatch) || dispatch.gate !== "review" || !receipt.id
      || dispatch.preApprovalVerificationId !== receipt.id || dispatch.roundId !== ledger.roundIdentity.roundId
      || receipt.prBodySha256 !== ledger.prBodySha256 || !Array.isArray(receipt.threads) || !Array.isArray(dispatch.units)) {
    throw new Error(error);
  }
  const fresh = new Set();
  for (const unit of dispatch.units) {
    const reads = unit?.workOrder?.requiredReads;
    if (!Array.isArray(unit?.angles) || !Array.isArray(reads) || reads.some((read) => ["known-findings", "prior-dispositions"].includes(read?.kind))
        || !reads.some((read) => read?.kind === "pr-body" && read.sha256 === ledger.prBodySha256)) throw new Error(error);
    for (const angle of unit.angles) {
      if (ledger.provenance.perAngle.some((entry: Json) => entry?.angle === angle && entry.carriedFromHead === undefined
          && entry.dispatchId === unit.executionIdentity && typeof unit.executionIdentity === "string")) fresh.add(angle);
    }
  }
  return { receipt, fresh };
}

function mayRecur(old: Json, finding: Json) {
  if (isSameDefect({ ...old, judgeDisposition: finding.judgeDisposition }, finding)) return true;
  // Edits can shift the line. Only distinct keys rule out recurrence within a file and angle.
  const file = resolveFindingFile(old);
  return Boolean(file) && file === resolveFindingFile(finding) && old.angle === finding.angle
    && (!old.defectKey || !finding.defectKey || old.defectKey === finding.defectKey);
}

async function verifyPreApprovalActs(options: VerifyOptions, gh: Gh, repoRoot: string) {
  const { repo, pr, headSha, ledgerPath } = options;
  const ledger = ledgerPath === undefined ? null : await readGateFindingsLedger(ledgerPath, { errorFactory: parseError, requireSeal: true });
  if (ledger && (ledger.repo !== repo || ledger.pr !== pr || ledger.headSha !== headSha || ledger.gate !== "review"
      || ledger.executionMode !== "fanout_fanin" || !["clean", "findings_present"].includes(ledger.verdict)
      || ledger.overallVerdict === "blocked" || ledger.roundIdentity?.completed !== true
      || typeof ledger.roundIdentity.roundId !== "string" || !ledger.roundIdentity.roundId.trim()
      || provenanceConsistencyError(ledger.provenance))) {
    throw new Error("Supply a settled fan-out review ledger for this repo, PR and head. Rerun the scoped review if the head moved.");
  }
  // An amended text can differ from the reviewer's, so it is no evidence that an earlier finding did not recur.
  if (ledger?.amendments !== undefined) {
    const recovery = `rerun \`gate write-findings-log --repo ${repo} --pr ${pr} --gate review --head-sha ${headSha} --findings-file <the round's fan-in ledger.json>\`, then rerun this command with --ledger and the path that write returns`;
    throw Object.assign(new Error(`Amended review ledger refused: its finding text was changed with --amend-text. Recovery: ${recovery}.`), { recovery });
  }
  const target = { repo, pr, headSha };
  const evidence = ledger ? await readVerificationEvidence(target, ledger, repoRoot) : null;
  const assertCurrent = async () => {
    const live = await runGhJson(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,isDraft,state,body"], gh);
    if (live?.isDraft !== true || live.state !== "OPEN" || normalizeFullHeadSha(live.headRefOid) !== headSha
        || typeof live.body !== "string" || (ledger && prBodySha256(live.body) !== ledger.prBodySha256)) {
      throw Object.assign(new Error(VERIFICATION_RECOVERY.head_changed), { code: "head_changed" });
    }
    return prBodySha256(live.body);
  };
  const prBodyDigest = await assertCurrent();
  const login = await resolveAuthenticatedLogin(gh);
  const { threads: listing, snapshot } = await fetchThreadsWithFullBodies({ repo, pr }, gh);
  const resolved = new Set(snapshot.threads.filter((thread: Json) => thread.isResolved).map((thread: Json) => thread.id));
  const threads = listing.filter((thread) => !resolved.has(thread.threadId));
  const tmpRoot = options.tmpRoot ?? resolveGateArtifactTmpRoot(repoRoot);
  const lookup = { repo, pr, headSha, tmpRoot, repoRoot };
  const angles = new Set<string | null>();
  const plannedThreads: Json[] = [];
  const unverified: { threadId: string; fingerprint: string | null; angle: string | null; reason: string; recovery: string }[] = [];
  const unreadableFailures: Failure[] = [];
  const rerun = `--verify-pre-approval --repo ${repo} --pr ${pr} --head-sha ${headSha}${ledger ? ` --ledger ${shellQuote(ledgerPath)}` : ""}${options.tmpRoot ? ` --tmp-root ${shellQuote(options.tmpRoot)}` : ""}`;
  const selectors = new Map<string, Json[]>();
  const record = (threadId: string, { fp, angle }: Member, reason: keyof typeof VERIFICATION_RECOVERY) => {
    unverified.push({ threadId, fingerprint: fp, angle, reason, recovery: VERIFICATION_RECOVERY[reason] });
  };
  const planned = new Map<string, Json>(evidence?.receipt.threads.map((entry: Json) => [entry.id, entry]));
  for (const thread of threads) {
    if (thread.isResolved) continue;
    const failure = unreadableFailure(thread, login, rerun);
    if (failure) unreadableFailures.push(failure);
    const saved = planned.get(thread.threadId);
    const review = snapshot.rootReviews.get(thread.threadId);
    const marker = parseFindingMarker(thread.body);
    const current = thread.author === login && marker && marker.severity !== "question" && marker.disposition !== "deferred"
      ? fixedActThreadMembers(thread.body, marker) : [];
    if (saved && (saved.reviewId !== review?.id || saved.round !== marker?.round
        || JSON.stringify(saved.members.map(({ priorHead, ...member }: Json) => member)) !== JSON.stringify(current))) {
      for (const member of saved.members) record(thread.threadId, member, "thread_changed");
      continue;
    }
    if (!current.length) continue;
    const members = [];
    const recurring = new Set();
    for (const member of current) {
      // cast: `current` holds members only for a marker, and priorPreApprovalCodeAct refuses a malformed member before it reads `fp`.
      const prior = await priorPreApprovalCodeAct({ ...lookup, ...(member as { fp: string; angle: string }), review, round: marker!.round });
      const plannedMember = { ...member, priorHead: prior?.headSha ?? null };
      members.push(plannedMember);
      // Fresh reviewers have not judged the finding yet.
      if (prior && ledger?.findings.some((finding) => findingFingerprintMatches(finding, member.fp!) // cast (and `findings!`): a prior act names its fingerprint and findings.
          || prior.findings!.some((old) => mayRecur(old, finding)))) {
        recurring.add(plannedMember);
      }
    }
    const plannedThread = { id: thread.threadId, reviewId: review?.id, round: marker!.round, members }; // cast: `current` is not empty, so there is a marker.
    const matchesPlan = JSON.stringify(saved) === JSON.stringify(plannedThread);
    let verified = Boolean(evidence);
    for (const member of members) {
      let reason: keyof typeof VERIFICATION_RECOVERY | undefined;
      if (!member.priorHead) reason = "prior_act_unverified";
      else if (recurring.has(member)) reason = "finding_recurred";
      else if (evidence && !matchesPlan) reason = "thread_changed";
      else if (evidence && !evidence.fresh.has(member.angle)) reason = "angle_not_reviewed";
      if (reason) {
        verified = false;
        record(thread.threadId, member, reason);
      }
    }
    if (members.every(({ priorHead }) => priorHead)) {
      for (const { angle } of members) angles.add(angle);
      plannedThreads.push(plannedThread);
    }
    if (verified) selectors.set(thread.threadId, members);
  }
  if (!evidence) {
    const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(target));
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await writeSealed(receiptPath, JSON.stringify({
      ...target, id: randomUUID(), prBodySha256: prBodyDigest, angles: [...angles].sort(), threads: plannedThreads,
    }));
  }
  const assertCurrentEvidence = async () => {
    await assertCurrent();
    await readVerificationEvidence(target, ledger, repoRoot);
  };
  const close = async (target: CloseTarget, runtime: Gh) => {
    try {
      await assertCurrentEvidence();
      const { comment: originalRoot } = assertReplyTargetFromSnapshot(snapshot, target);
      const readTarget = async () => {
        const { thread, comment, parsed } = await validateReplyTarget(target, runtime);
        // cast: captureParsedReviewThreads sets `rootReviews` on its parsed JSON.
        const review = (parsed as Json).rootReviews.get(target.threadId);
        const originalReview = snapshot.rootReviews.get(target.threadId);
        if (comment.author.login !== login || comment.body !== originalRoot.body
            || review?.id !== originalReview.id || review.body !== originalReview.body) {
          throw Object.assign(new Error(VERIFICATION_RECOVERY.thread_changed), { code: "thread_changed" });
        }
        return thread.isResolved ? null : parsed;
      };
      const live = await readTarget();
      if (!live) return;
      if (!live.comments.some((comment) => comment.threadId === target.threadId
          && comment.author.login === login && comment.body === target.body)) {
        // cast (both): replyAndMaybeResolve has no types yet and infers `null` and a runtime without `runChild`.
        await replyAndMaybeResolve({ ...target, validatedSnapshot: live as never, resolve: false }, runtime as never);
        await assertCurrentEvidence();
        if (!(await readTarget())) return;
      }
      await resolveThread(target.threadId, runtime);
    } catch (error: any) {
      const reason = ["head_changed", "thread_changed"].includes(error?.code) ? error.code : "close_failed";
      for (const member of selectors.get(target.threadId)!) // cast: only a thread of `selectors` reaches this close.
        record(target.threadId, member, reason);
      throw error;
    }
  };
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "draft pre-approval verification", repo, pr, threads, snapshot, login, close },
    gh,
    (thread) => selectors.get(thread.threadId),
    (marker, summary, members) => {
      summary(); // The reply does not quote it, but a thread with no parseable summary stays open.
      return `<!-- dev-loops:verified-pre-approval ${headSha} ${ledger!.prBodySha256 /* cast: a selector needs evidence, which needs a ledger */} ${marker.fp} -->\n`
        + `Verified at draft head ${headSha}. The scoped review did not raise these findings again:\n`
        + members.map(({ fp, angle, priorHead }) => `- ${fp} (${angle}), judged act in pre-approval at ${priorHead}.`).join("\n");
    },
  );
  for (const { threadId } of dispositionFailures) {
    if (unverified.some((item) => item.threadId === threadId)) continue;
    for (const member of selectors.get(threadId!)!) record(threadId!, member, "close_failed"); // cast (all `!`): the close pass reports only threads of `selectors`.
  }
  const failures = [...unreadableFailures, ...dispositionFailures];
  return {
    ok: true, repo, pr, headSha, angles: [...angles].sort(),
    fixedActClosed: closed, unresolvedGateThreadCount: countUnresolvedGateAuthoredThreads(threads, login) - closed,
    unverified, ...(failures.length > 0 ? { dispositionFailures: failures } : {}),
  };
}

// The gate context sits in the reviewed worktree while the ledger sits in the main checkout. repoRoot is the reviewed worktree, so
// readReviewedBodySha256 keeps its guard: a digest found only in another checkout belongs to an earlier same-head round and fails closed.
async function readRecordedBodyDigest(options: Parameters<typeof readReviewedBodySha256>[0] & { repo: string; pr: number; gate: string }, verdictHead: string, repoRoot: string) {
  try {
    const digest = await readReviewedBodySha256(options, verdictHead, repoRoot);
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return null;
    // A later same-head build rewrites the pr-body read with the edited body while the sticky baseline keeps the first body, so a differing baseline means the disposing round's body is unknown.
    const baseline = (await readGateContext({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: verdictHead }, { repoRoot }).catch(() => null))?.prBodyBaselineSha256;
    if (typeof baseline === "string" && baseline !== digest) throw new Error(`body_read_unrecorded: the context at ${verdictHead} was rebuilt at the same head (its sticky baseline ${baseline.slice(0, 12)} differs from its pr-body read ${digest.slice(0, 12)}), so the disposing round's body is unknown`);
    return digest;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message.replace(/,? or fix the items with a commit/, "")}; rerun the same-head clean gate verdict post from the reviewed worktree, or escalate`);
  }
}

// PR-body act close (GATE-EXEC-THREAD-DISPOSITION): a gate-authored thread whose every marker the judge disposed `act`
// with remedyKind pr_body closes once the live PR body differs from the pr-body read recorded at that marker's verdict head.
// The comparison ignores checkbox state: it uses checkbox-neutral digests, so a tick or untick alone is no edit. The changed
// body is the evidence (ADR 0271); the reply cites both raw digests and no commit. An unchanged body leaves the thread open
// silently, and so does a live body equal to the deferral release of the recorded body (ADR 3892: the tool's own edit is
// not the remedy); an unrecorded or unreadable baseline fails closed in dispositionFailures.
async function runPrBodyActClosePass({ repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, ledgerPath, currentBodySha256 = null, allowedRefs = [] }: PassArgs & { ledgerPath?: string; currentBodySha256?: string | null }, gh: Gh) {
  const { env, ghCommand, runChild } = gh;
  let liveDigest: string | undefined;
  let liveNeutralDigest: string | undefined;
  let liveFailure: string | null = null; // A failed live read is cached once per run and recorded for each candidate.
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "PR-body act", repo, pr, threads, snapshot, login, allowedRefs },
    gh,
    (thread, marker) => resolveThreadDisposition("act", { fp: marker.fp, threadBody: thread.body, remedyKind: "pr_body", findings, repo, pr, gate, headSha, tmpRoot, repoRoot, currentBodySha256 }),
    async (marker, summary, judgement, thread) => {
      const recorded = [];
      const unchangedDigests = [];
      for (const { head: verdictHead, digest: ledgerDigest } of judgement.verdicts) {
        // The disposing ledger's own digest wins; the context path (with its fail-closed refusals) serves only a ledger that recorded none.
        const digest = ledgerDigest ?? (verdictHead ? await readRecordedBodyDigest({ repo, pr, gate, findingsLedger: ledgerPath }, verdictHead, repoRoot) : null);
        if (!digest) throw new Error(`body_read_unrecorded: no pr-body digest is recorded for the verdict head of thread ${thread.threadId} (${verdictHead || "unknown head"}); left open`);
        recorded.push(digest);
        unchangedDigests.push(...await readReleasedBodyDigest({ repo, pr, gate, tmpRoot }, verdictHead, digest, repoRoot));
      }
      if (liveFailure) throw new Error(liveFailure);
      if (liveDigest === undefined) {
        try {
          const { body } = await runGhJson(["pr", "view", String(pr), "--repo", repo, "--json", "body"], { env, ghCommand, runChild });
          liveDigest = prBodySha256(body);
          liveNeutralDigest = checkboxNeutralSha256(body);
        } catch (err) {
          liveFailure = `body_read_failed: ${err instanceof Error ? err.message : String(err)}`;
          throw new Error(liveFailure);
        }
      }
      if (unchangedDigests.includes(liveNeutralDigest!)) return null; // cast: the live read above set both digests or threw.
      // Null means the body edit is not applied yet (a tick or the release rewrite alone is not the remedy).
      const was = [...new Set(recorded)].map((d) => d.slice(0, 12)).join(", ");
      return `${GATE_REJECT_CLOSE_REPLY_PREFIX}round ${round}, fingerprint ${marker.fp}, severity ${marker.severity}, angle ${marker.angle}): Examined on merits: "${summary()}" was accepted by the judge with a PR-body remedy, and the PR body changed after the verdict (digest ${was} to ${liveDigest.slice(0, 12)}), so no file change applies.`;
    },
  );
  return { prBodyActClosed: closed, dispositionFailures };
}

const NO_JUDGE_RATIONALE_TEXT = "the judge rejected this finding on its merits; no rationale text is recorded for it";

// judgeRationale is untrusted free text (the same trust boundary as a
// finding's summary/angle, formatDeferredFindingEntry above): a rationale
// citing a bare issue/PR reference would otherwise throw inside
// replyAndMaybeResolve's own guardCommentBodyNoIssuePrIds call, leaving the
// thread unresolved and re-deadlocking on every rerun (ADR 0088) —
// neutralizeBareIssuePrIds runs on the raw text, before escapeProse, for
// the same reason formatDeferredFindingEntry orders them that way.
function rejectCloseMessage({ fp, severity, angle, round, rationale, summary }: { fp: string; severity: string; angle: string; round: number; rationale?: string | null; summary: () => string }) {
  const rationaleText = rationaleProse(rationale ?? NO_JUDGE_RATIONALE_TEXT);
  const head = `${GATE_REJECT_CLOSE_REPLY_PREFIX}round ${round}, fingerprint ${fp}, severity ${severity}, angle ${angle}): `;
  if (severity === "question") return `${head}the judge rejected this question — ${rationaleText}.`;
  return `${head}Examined on merits: "${summary()}" was reviewed against current scope and acceptance criteria; the judge rejected the finding — ${rationaleText}.`;
}

// Reply + resolve every judge-rejected question and every judge-rejected medium or low
// defect thread (ADR 0144; neither needs an answer reply). Never stamps
// disposition=deferred (this is not a deferral) and never files a deferral comment (a
// rejected finding is never fileable). A
// per-candidate failure is recorded in dispositionFailures rather than
// deadlocking the batch, mirroring runDispositionPass.
async function runRejectClosePass({ repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, allowedRefs = [] }: PassArgs, gh: Gh) {
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "judge-rejected", repo, pr, threads, snapshot, login, allowedRefs },
    gh,
    async (thread, marker) => {
      if (marker.severity !== "question" && !isRejectClosableSeverity(marker.severity)) return null;
      const judgement = await resolveThreadRejection({ fp: marker.fp, threadBody: thread.body, findings, repo, pr, gate, headSha, tmpRoot, repoRoot });
      return judgement?.disposition === "reject" ? judgement : null;
    },
    (marker, summary, judgement) => rejectCloseMessage({ fp: marker.fp, severity: marker.severity, angle: marker.angle, round, rationale: judgement.rationale, summary }),
  );
  return { rejectClosed: closed, dispositionFailures };
}

// ---------------------------------------------------------------------------
// Folded filing (GATE-COMMENT-INLINE-SEVERITY-FLOOR)
// ---------------------------------------------------------------------------
//
// A finding below the gate's inlineSeverityFloor never gets an inline/
// body-filed thread of its own — upsert-checkpoint-verdict.mjs folds it into
// the verdict body's Details block instead (renderVerdictDetailsBlock),
// so it never reaches selectDispositionTargets. The filing rule is the judge's
// alone (isDeferredAtRound): a folded finding the judge disposed `defer` joins
// the round's batched deferral comment, exactly like a fileable THREAD target
// (on a linked spec issue target only; a PR target posts no comment). A folded
// finding with any other disposition is never filed (already recorded, visible,
// in the folded <details> block itself; that IS its resolved-with-rationale
// record).
function selectFoldedFileableEntries({ findings, floor }: { findings: Json[]; floor: string }) {
  return findings
    .filter((f) => isBelowInlineFloor(f.severity, floor))
    // A nit is never filed, even as a member of a deferred cluster.
    .filter((f) => f.severity !== "nit")
    // An act finding goes to the fixer, never the deferral record (ADR 0089);
    // a fingerprint whose ledger entries disagree is ambiguous and fails closed.
    .filter((f) => isDeferredAtRound(f.judgeDisposition))
    .filter((f) => !currentLedgerActOrAmbiguous(findings, fingerprintFinding(f)))
    .map((f) => ({ fingerprint: fingerprintFinding(f), severity: f.severity, angle: f.angle, summary: f.summary }));
}

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

export function parseCloseGateFindingsCliArgs(argv: string[]) {
  // tmpRoot defaults to undefined (not "tmp") so an OMITTED --tmp-root falls
  // through to the main-worktree ledger anchor in closeGateFindings; an explicit
  // --tmp-root still overrides. A literal "tmp" default would make that fallback
  // dead for the normal CLI path and keep the round cross-check worktree-relative.
  const options: CloseOptions = { help: false, ledgerPath: undefined, tmpRoot: undefined, allowedRefs: [] };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      ledger: { type: "string" },
      "verify-pre-approval": { type: "boolean" },
      repo: { type: "string" },
      pr: { type: "string" },
      "head-sha": { type: "string" },
      "tmp-root": { type: "string" },
      "allowed-refs": { type: "string" },
      "operator-focus-file": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "ledger") {
      const p = requireTokenValue(token, parseError).trim();
      if (p.length === 0) {
        throw parseError("--ledger requires a non-empty path");
      }
      options.ledgerPath = p;
      continue;
    }
    if (token.name === "verify-pre-approval") {
      options.verifyPreApproval = true;
      continue;
    }
    if (token.name === "repo") {
      const { owner, name } = parseRepoSlug(requireTokenValue(token, parseError).trim());
      options.repo = `${owner}/${name}`;
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "head-sha") {
      options.headSha = normalizeFullHeadSha(requireTokenValue(token, parseError));
      if (!options.headSha) throw parseError("--head-sha requires a full head SHA");
      continue;
    }
    if (token.name === "tmp-root") {
      const t = requireTokenValue(token, parseError).trim();
      if (t.length === 0) {
        throw parseError("--tmp-root requires a non-empty path");
      }
      options.tmpRoot = t;
      continue;
    }
    if (token.name === "operator-focus-file") {
      options.operatorFocusFile = requireTokenValue(token, parseError).trim();
      if (options.operatorFocusFile.length === 0) throw parseError("--operator-focus-file requires a non-empty path");
      continue;
    }
    if (token.name === "allowed-refs") {
      options.allowedRefs = parseAllowedRefsCsv(requireTokenValue(token, parseError), "--allowed-refs", parseError);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.verifyPreApproval) {
    if (!options.repo || !options.pr || !options.headSha) throw parseError("--verify-pre-approval requires --repo, --pr and --head-sha");
    if (options.allowedRefs.length > 0) throw parseError("--allowed-refs only applies to the normal disposition pass");
    if (options.operatorFocusFile !== undefined) throw parseError("--operator-focus-file only applies to the normal disposition pass");
  } else if (options.repo || options.pr || options.headSha) {
    throw parseError("--repo, --pr and --head-sha require --verify-pre-approval");
  } else if (options.ledgerPath === undefined) {
    throw parseError("Missing required argument: --ledger <path>");
  }
  return options;
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export async function closeGateFindings(options: CloseOptions, { env = process.env, ghCommand = "gh", runChild, repoRoot = process.cwd() }: Gh & { repoRoot?: string } = {}) {
  const gh = { env, ghCommand, runChild };
  // Loaded first: both forms write, so a broken file refuses before any read or write.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  // cast: the parser refuses --verify-pre-approval without --repo, --pr and --head-sha.
  if (options.verifyPreApproval) return verifyPreApprovalActs(options as VerifyOptions, gh, repoRoot);
  const ledger = await readGateFindingsLedger(options.ledgerPath!, { errorFactory: parseError }); // cast: the parser refuses a run without --ledger.
  const { repo, pr, gate, headSha, verdict, provenance, prBodySha256: ledgerBodySha256 } = ledger;
  // Read before the first GitHub call, so a bad path fails with nothing written.
  const operatorClosed = closedFingerprints(await readOperatorFocusFile(options.operatorFocusFile));
  // A caller that merged judge dispositions onto the ledger in memory passes them, so the close reads what the post judged.
  const findings = options.findings ?? ledger.findings;
  // The findings-log ledger (resolveGateRound's local-count cross-check) is
  // anchored at the MAIN worktree; default there so a close running
  // inside a linked worktree still counts the centralized prior-round ledgers.
  // An explicit --tmp-root still wins.
  const tmpRoot = options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot);

  // 1. The authenticated login — the trust boundary for the gate-authored
  // provenance decision below, resolved once rather than trusted from rendered
  // marker text.
  const login = await resolveAuthenticatedLogin(gh);

  // 2. Round (gate-scoped; both verdict surfaces plus the local ledger count).
  const reviews = await listPrReviews({ repo, pr }, gh);
  const issueComments = await listIssueComments({ repo, pr }, gh);
  const round = await resolveGateRound({
    repo, pr, gate, headSha, tmpRoot, repoRoot,
    reviews: filterTrustedRoundInputs(reviews, login),
    issueComments: filterTrustedRoundInputs(issueComments, login),
  });

  // 3. Resolve this gate's per-gate medium fix window and inline severity
  // floor (GATE-COMMENT-INLINE-SEVERITY-FLOOR) together.
  const gateConfigKey = gateRow(gate)?.settingsKey ?? gate; // a gate without a section reads its name, which gets the built-in defaults.
  const inlineSeverityFloor = resolveGateConfig(config, gateConfigKey)?.inlineSeverityFloor ?? "medium";

  // 4. Thread snapshot for the disposition pass. A carried-open thread from an
  // earlier round must be reconciled against THIS round regardless of whether
  // this round posted anything of its own.
  // Folded findings (GATE-COMMENT-INLINE-SEVERITY-FLOOR) never get a thread,
  // so their fileable subset joins the thread pass's batched deferral comment
  // on a linked spec issue target only. A PR target posts no comment.
  const { threads: allThreads, snapshot } = await fetchThreadsWithFullBodies({ repo, pr }, gh);
  // A marker that cannot be read never counts as a closed finding, so no pass replies to or resolves its thread.
  const unreadableFailures: Failure[] = [];
  // The rerun must decide with the same inputs as this pass.
  const rerun = `--ledger ${shellQuote(options.ledgerPath)}${options.operatorFocusFile !== undefined ? ` --operator-focus-file ${shellQuote(options.operatorFocusFile)}` : ""}${options.tmpRoot ? ` --tmp-root ${shellQuote(options.tmpRoot)}` : ""}${options.allowedRefs?.length ? ` --allowed-refs ${options.allowedRefs.join(",")}` : ""}`;
  // The command reads the file, so dispositions that only options.findings holds must be written to it first.
  const beforeRerun = options.findings?.some((finding: Record<string, any>, index: number) => finding.judgeDisposition && !ledger.findings[index]?.judgeDisposition)
    ? "write the findings log again with `write-gate-findings-log.mjs --judge-verdict <path>` and pass its output path as `--ledger`, "
    : "";
  const threads = allThreads.filter((thread) => {
    const failure = unreadableFailure(thread, login, rerun, beforeRerun);
    if (!failure) return true;
    unreadableFailures.push(failure);
    return false;
  });
  const foldedEntries = selectFoldedFileableEntries({ findings, floor: inlineSeverityFloor });
  const trackerProvider = resolveTrackerProvider(config);
  const { deferredResolved, foldedFiled, followUpIssueNumber, closingRelationship, dispositionFailures } = await runDispositionPass(
    { repo, pr, gate, headSha, tmpRoot, repoRoot, round, threads, snapshot, login, findings, foldedEntries, trackerProvider, allowedRefs: options.allowedRefs ?? [] },
    gh,
  );

  // 4b. Reject-close pass (ADR 0088, widened by ADR 0144): a
  // judge-rejected `question` thread or a judge-rejected medium/low defect
  // thread has no other sanctioned resolution path. Runs against the SAME
  // pre-defer `threads` snapshot as the disposition pass above —
  // selectDispositionTargets skips every thread this pass owns, so the two
  // passes never contend for the same thread.
  const { rejectClosed, dispositionFailures: rejectCloseFailures } = await runRejectClosePass(
    { repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, allowedRefs: options.allowedRefs ?? [] },
    gh,
  );
  const { evidenceOnlyClosed, dispositionFailures: evidenceOnlyFailures } = await runEvidenceOnlyClosePass(
    { repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, allowedRefs: options.allowedRefs ?? [] },
    gh,
  );

  // Gate-authored threads still unresolved AFTER the defer pass: the pre-defer
  // total minus deferredResolved (only the targets runDispositionPass actually
  // replied+resolved — a per-target failure is recorded in dispositionFailures
  // and stays counted here rather than deadlocking the batch). This is high
  // not yet closed by the fixed-act close, in-window medium, a question the judge did not defer or reject, or any
  // triaged-but-not-closed gate-authored thread. Folded findings never create
  // a thread (they fold into the verdict body's <details> block instead), so
  // they never enter this count either way. The gate-close assertion
  // (fetchDraftGateEvidence / ready-for-review) refuses ready-for-review while
  // this is non-zero. `threads` is the PRE-DEFER snapshot; runDispositionPass
  // resolves threads via the GitHub API but does not mutate this in-memory
  // array's `isResolved` flags — re-fetch here if a future change makes it do
  // so (GATE-EXEC-FINDING-THREADS). rejectClosed (ADR 0088) subtracts the same
  // way deferredResolved does: both passes reply+resolve a thread this count
  // would otherwise still include.
  const { prBodyActClosed, dispositionFailures: prBodyActFailures } = await runPrBodyActClosePass(
    { repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, ledgerPath: options.ledgerPath, currentBodySha256: ledgerBodySha256, allowedRefs: options.allowedRefs ?? [] },
    gh,
  );
  const records = filterTrustedRoundInputs([...reviews.filter((r: Json) => r.state !== "PENDING"), ...issueComments], login);
  const { fixedActClosed, dispositionFailures: fixedActFailures } = await runFixedActClosePass(
    { repo, pr, gate, headSha, round, threads, snapshot, login, findings, tmpRoot, repoRoot, verdict, provenance, executionMode: ledger.executionMode, priorItems: ledger.priorItems, records, closed: operatorClosed, allowedRefs: options.allowedRefs ?? [] },
    gh,
  );
  const { convergedActClosed, dispositionFailures: convergedFailures } = await runConvergedActClosePass(
    { repo, pr, gate, headSha, round, threads, snapshot, login, findings, records, closed: operatorClosed, repoRoot, allowedRefs: options.allowedRefs ?? [] },
    gh,
  );
  const unresolvedGateThreadCount = countUnresolvedGateAuthoredThreads(allThreads, login) - deferredResolved - rejectClosed - evidenceOnlyClosed - prBodyActClosed - fixedActClosed - convergedActClosed;
  const combinedDispositionFailures = [...unreadableFailures, ...(dispositionFailures ?? []), ...rejectCloseFailures, ...evidenceOnlyFailures, ...prBodyActFailures, ...fixedActFailures, ...convergedFailures];

  const result: CloseResult = { ok: true, repo, pr, gate, headSha, round, deferredResolved, rejectClosed, evidenceOnlyClosed, prBodyActClosed, fixedActClosed, unresolvedGateThreadCount, foldedFiled };
  if (convergedActClosed > 0) result.convergedActClosed = convergedActClosed;
  // GATE-EXEC-DEFERRAL-RECORD: only present when the round had a fileable
  // deferral — the number of the comment target (linked spec issue or PR).
  if (followUpIssueNumber !== undefined) {
    result.followUpIssueNumber = followUpIssueNumber;
  }
  // ADR 3892: present when the deferral target came from the closing relationship.
  if (closingRelationship !== undefined) result.closingRelationship = closingRelationship;
  // GATE-EXEC-THREAD-DISPOSITION: surface any target whose reply could not be built/posted this pass,
  // so a malformed thread body is diagnosable instead of silently swallowed
  // (it also keeps unresolvedGateThreadCount non-zero, blocking gate close).
  if (combinedDispositionFailures.length > 0) {
    result.dispositionFailures = combinedDispositionFailures;
  }
  return result;
}

async function main() {
  let options: CloseOptions;
  try {
    options = parseCloseGateFindingsCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  // Reject a bad --jq or --fields before the first gh call, so a late output error cannot trigger a duplicate retry.
  const outputError = preflightJqFilter(options.jq) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
  try {
    const result = await closeGateFindings(options);
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseCloseGateFindingsCliArgs(process.argv.slice(2)).help);
  await main();
}
