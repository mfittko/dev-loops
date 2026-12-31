/**
 * Shared gate finding-surface primitives.
 *
 * A gate round has exactly ONE visible surface: the PR review
 * upsert-checkpoint-verdict.mjs posts (verdict-marker body + inline finding
 * comments). This module owns everything both that poster and the
 * close-gate-findings.mjs disposition pass need to agree on — fingerprints,
 * finding/review markers, the in-diff position walk, the ledger read, and the
 * round number — so the two can never drift apart on a shape they both parse.
 */
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isCleanDraftVerdict } from "@dev-loops/core/loop/pr-gate-coordination";
import { DRAFT_VERDICT_PREFIX } from "@dev-loops/core/loop/reviewer-loop-state";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { matchGateReviewCommentHeader } from "@dev-loops/core/github/copilot-helpers";
import { isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { commentIssue as coreCommentIssue, keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { detectClosingKeyword } from "@dev-loops/core/github/closing-ref-guard";
import { closingRefs, prBodyReopensIssue, releaseClosingRefs } from "../loop/_slice-linkage.mjs";
import { editPr as coreEditPr } from "./edit-pr.mjs";
import { JUDGE_DISPOSITIONS, SEVERITY_ORDER, VALID_SEVERITIES, baseAngleName, hasLocatableShape, normalizeSeverity, resolveFindingFile } from "@dev-loops/core/loop/gate-fanin";
import { assertGhSuccess, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import {
  parseJsonText,
  resolveDraftGateRoundResetMs,
  sanitizeCopilotSummonTokens,
  summarizeCopilotReviews,
  summarizeGateReviewCommentMarkers,
  summarizeGateReviewComments,
} from "../_core-helpers.mjs";
import { runGitCommand } from "../lib/git-delta.mjs";
import { normalizeFullHeadSha } from "../lib/head-sha.mjs";
import { loadKnownRuleIds } from "../lib/known-rule-ids.mjs";
import { BALANCED_CODE_SPAN_RE, escapeProse, flattenPaginatedSlurp, listIssueComments, renderEvidenceOnlyLabel, resolveAuthenticatedLogin, sanitizeCodeSpan, sanitizeInline } from "./post-gate-findings.mjs";
import { ghJson } from "@dev-loops/core/github/gh";
import { PROBLEM_CAP, RECOMMENDATION_CAP, cutAtSentence, normalizeFindingSummary } from "./_gate-finding-text.mjs";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { carryFromPostedVerdict } from "./_carried-verdict.mjs";
import { buildLogPath } from "./_gate-artifact-paths.mjs";
import { OUT_OF_BAND_WRITE, readSealed } from "./_gate-artifact-seal.mjs";
import { BODY_EXCERPT_MAX_CHARS, fetchAllReviewThreads } from "./list-review-threads.mjs";
import { captureParsedReviewThreads } from "./_review-thread-mutations.mjs";
import { guardCommentBodyNoIssuePrIds, neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { wrapOperatorOwnedPhrases } from "@dev-loops/core/github/operator-owned-lines";
import { GATE_NAMES, GATE_VERDICTS } from "./_gate-names.mjs";

// The one predicate for "counts as a submitted review with content": every
// consumer (verdict evidence, round resolution, fingerprint suppression) MUST
// share this function, never restate the expression — two restatements
// drifted apart once already.
function isSubmittedReview(r) {
  return Boolean(r) && typeof r === "object" && r.state !== "PENDING"
    && typeof r.submitted_at === "string" && r.submitted_at.trim().length > 0
    && typeof r.body === "string" && r.body.trim().length > 0;
}

export function normalizePrReviewsPayload(payload) {
  return flattenPaginatedSlurp(payload)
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

const VALID_LEDGER_VERDICTS = new Set(GATE_VERDICTS);
const VALID_GATES = new Set(GATE_NAMES);

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

// Slugs a marker field to a single safe token: a stray space would split the
// marker into unparseable garbage, and an over-long value would push it past
// list-review-threads.mjs's 200-char listing excerpt, silently hiding the
// thread from disposition and the unresolved-thread gate check.
const MARKER_FIELD_MAX_CHARS = 40;

function slugForMarker(value) {
  const slug = String(value).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const bounded = slug.length > MARKER_FIELD_MAX_CHARS ? slug.slice(0, MARKER_FIELD_MAX_CHARS) : slug;
  return bounded.length > 0 ? bounded : "unknown";
}

// A thread or body-filed finding is deferred (and may be filed on the deferral
// comment target) only when the judge disposed its cluster `defer`. Severity
// and round never decide: the medium fix window is a judge input. An
// unjudged finding, or any other judge disposition, is never deferred here.
export function isDeferredAtRound(judgeDisposition) {
  return judgeDisposition === "defer";
}

// Filing follows the same single rule as deferral: the judge's `defer` carries
// its own follow-up draft, so a deferred finding is always fileable.
export const isFileableDeferral = isDeferredAtRound;

// Fold a finding out of inline threads when its severity ranks below `floor`
// in SEVERITY_ORDER. An unknown severity or floor returns false (post inline):
// inline is the fail-safe surface — it creates a resolvable thread that blocks
// gate-close, never silently hidden.
//
// A `question` NEVER folds, at any floor: it stays visible so the operator sees it, and an accepted or
// unjudged one posts inline (a question never blocks; such a thread leaves through the deferral close).
// `question` sorts ABOVE `medium` in SEVERITY_ORDER, so the
// default floor already keeps it inline. The config floor enum is now constrained
// to <= `medium` (["medium","low","nit"]), so a config-driven floor can no longer
// even reach the case where a question would rank below it. This guard is
// defense-in-depth: it documents the invariant and holds even for a hand-passed
// floor value the config no longer permits (e.g. `"high"`), since isBelowInlineFloor
// is a pure function not bound to the schema.
export function isBelowInlineFloor(severity, floor) {
  const sev = normalizeSeverity(severity);
  if (sev === "question") return false;
  const si = SEVERITY_ORDER.indexOf(sev);
  const fi = SEVERITY_ORDER.indexOf(normalizeSeverity(floor));
  if (si === -1 || fi === -1) return false;
  return si > fi;
}

// Per-finding suppression + disposition marker. Deliberately carries no `gate`
// field: the fingerprint dedupe is intentionally cross-gate (a draft-gate
// deferral suppresses re-raising the same finding at pre-approval too).
// `disposition` is optional: pass "deferred" only when the finding is disposed
// as deferred at render time (a body-filed finding, which never gets its own
// resolvable thread, must be stamped up front). FINDING_MARKER_RE (below)
// only accepts the literal `deferred` here, so throw at the one place the
// marker is built rather than let a producer and reader disagree.
const VALID_MARKER_DISPOSITIONS = new Set(["deferred"]);

// `issue` is the number of the deferral target a `disposition=deferred`
// finding points at (GATE-EXEC-DEFERRAL-RECORD): the linked spec issue, which
// gets the batched deferral comment, or the PR, which gets no comment and whose
// stamped-thread marker plus resolving reply are the record. The marker itself carries
// the re-attachment pointer.
//
// `operatorVisible` is the explicit operator-visibility signal a `low`
// finding's own producer attaches — rendered as the marker's `ov=1` field
// only when `operatorVisible === true`; omitted (the default) is NOT
// operator visible. This is the ONE place the signal is defined: a producer
// sets `operatorVisible: true` on the finding object fed through the ledger
// (write-gate-findings-log.mjs's `--findings`/`--findings-file`); nothing
// infers visibility from a finding's own text. It is a marker annotation only:
// it never sets a disposition, and a deferral is filed only when the judge
// disposed `defer`.
export function buildFindingMarker({ fp, severity, angle, round, operatorVisible, disposition, issue }) {
  if (operatorVisible !== undefined && typeof operatorVisible !== "boolean") {
    throw new Error(`buildFindingMarker: operatorVisible must be a boolean (or omitted), got ${JSON.stringify(operatorVisible)}`);
  }
  if (disposition !== undefined && !VALID_MARKER_DISPOSITIONS.has(disposition)) {
    throw new Error(`buildFindingMarker: disposition must be "deferred" (or omitted), got ${JSON.stringify(disposition)}`);
  }
  if (issue !== undefined && (!Number.isInteger(issue) || issue <= 0)) {
    throw new Error(`buildFindingMarker: issue must be a positive integer (or omitted), got ${JSON.stringify(issue)}`);
  }
  const operatorVisibleField = operatorVisible === true ? " ov=1" : "";
  const dispositionField = disposition ? ` disposition=${slugForMarker(disposition)}` : "";
  const issueField = issue !== undefined ? ` issue=${issue}` : "";
  return `<!-- dev-loops:finding ${fp} severity=${slugForMarker(severity)} angle=${slugForMarker(angle)} round=${round}${operatorVisibleField}${dispositionField}${issueField} -->`;
}

// Anchored to the START of a line (multiline `m`): a marker quoted mid-line
// inside a finding's own free text (e.g. a recommendation that pastes a prior
// marker as an example) must never be honored as a real marker. Every marker
// this module renders is always the first character of its own line, so this
// anchor costs nothing against genuine markers.
export const FINDING_MARKER_RE = /^<!--\s*dev-loops:finding\s+([0-9a-f]{16})\s+severity=([a-z0-9._-]+)\s+angle=([a-z0-9._-]+)\s+round=(\d+)(?:\s+ov=(1))?(?:\s+disposition=(deferred))?(?:\s+issue=(\d+))?\s*-->/m;
const FINDING_MARKER_FP_ONLY_RE = /^<!--\s*dev-loops:finding\s+([0-9a-f]{16})\b/gm;

export function parseFindingMarker(text) {
  const match = typeof text === "string" ? text.match(FINDING_MARKER_RE) : null;
  if (!match) return null;
  return {
    fp: match[1],
    severity: normalizeSeverity(match[2]),
    angle: match[3],
    round: Number(match[4]),
    operatorVisible: match[5] === "1",
    disposition: match[6] ?? null,
    issue: match[7] ? Number(match[7]) : null,
  };
}

// Round is embedded here (an addition beyond the finding marker's own round=,
// which cannot be reliably attributed back to one gate without a second
// network round-trip) so the round cross-check can be computed from review
// bodies alone, correctly scoped to THIS gate.
export function buildReviewHeaderMarker({ gate, headSha, round }) {
  return `<!-- dev-loops:gate-findings-review ${gate} ${headSha} round=${round} -->`;
}

// Line-start anchored (see FINDING_MARKER_RE): the header this module renders
// is always on its own line, never quoted mid-line.
const REVIEW_HEADER_RE = /^<!--\s*dev-loops:gate-findings-review\s+(draft_gate|pre_approval_gate)\s+([0-9a-f]{7,64})\s+round=(\d+)\s*-->/m;

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

// 16-hex sha256 over path + normalized summary. Line is deliberately excluded
// (it drifts across heads); angle/severity are excluded (a cross-gate or
// cross-severity re-raise of the same underlying finding must still dedupe).
// files[0] is trimmed here too (readGateFindingsLedger also normalizes it)
// for any other caller of this function.
export function fingerprintFinding(finding) {
  const filePath = Array.isArray(finding.files) && finding.files.length > 0 ? String(finding.files[0]).trim() : "";
  const normalizedSummary = normalizeFindingSummary(finding.summary);
  return createHash("sha256").update(`${filePath}|${normalizedSummary}`).digest("hex").slice(0, 16);
}

export function collectFingerprints(text, set) {
  if (typeof text !== "string") return;
  for (const match of text.matchAll(FINDING_MARKER_FP_ONLY_RE)) {
    set.add(match[1]);
  }
}

export function fixedActThreadMembers(body, marker) {
  const members = new Map([[`${marker.fp}:${marker.angle}`, { fp: marker.fp, angle: marker.angle, severity: marker.severity }]]);
  const validOffsets = new Set();
  for (const match of body.matchAll(new RegExp(FINDING_MARKER_RE.source, "gm"))) {
    const [, fp, severity, angle, round] = match;
    if (!Number.isSafeInteger(Number(round)) || Number(round) < 1) continue;
    validOffsets.add(match.index);
    const key = `${fp}:${angle}`;
    if (!members.has(key)) members.set(key, { fp, angle, severity: normalizeSeverity(severity) });
  }
  const malformed = [];
  for (const match of body.matchAll(/^<!--\s*dev-loops:finding\b(?:[ \t]+([0-9a-f]{1,16})\b)?/gm)) {
    if (validOffsets.has(match.index)) continue;
    const angle = /^\s+severity=[a-z0-9._-]+\s+angle=([a-z0-9._-]+)\b/.exec(body.slice(match.index + match[0].length))?.[1] ?? null;
    malformed.push({ fp: match[1] ?? null, angle, malformed: true });
  }
  return [...members.values(), ...malformed];
}

/** A gate thread is deferred only when its body carries a finding marker and every marker fingerprint on it is in deferredFps. */
export function isDeferredGateThread(body, deferredFps) {
  const marker = parseFindingMarker(body);
  if (!marker) return false;
  const fps = new Set([marker.fp]);
  collectFingerprints(body, fps);
  return [...fps].every((fp) => deferredFps.has(fp));
}

/**
 * The resolved gate-authored threads of a raw review-threads payload, kept slim for the decline-closed set:
 * { fps, repliedAt } per thread whose root comment author is the authenticated gate login and whose root carries a finding marker.
 * `repliedAt` holds the creation time (ms) of each later comment authored by that login; a reply by another login closes nothing. A missing login yields none (GATE-REVIEW-COMMENT-TRUST).
 */
export function resolvedGateThreadsOf(threadsPayload, login) {
  if (!login || !Array.isArray(threadsPayload)) return [];
  return threadsPayload.flatMap((node) => {
    const [root, ...replies] = node?.comments?.nodes ?? [];
    if (!node?.isResolved || root?.author?.login !== login) return [];
    const marker = parseFindingMarker(root.body);
    if (!marker) return [];
    const fps = new Set([marker.fp]);
    collectFingerprints(root.body, fps);
    return [{ fps: [...fps], repliedAt: replies.filter((r) => r?.author?.login === login).map((r) => Date.parse(r?.createdAt)).filter(Number.isFinite) }];
  });
}

/**
 * GATE-EXEC-THREAD-DISPOSITION: the fingerprints the coordinator closed with a decline reply for the round logged at `since` (ms).
 * One reply posted after the round's ledger was logged binds the thread to that round: an earlier round's close replies predate it.
 * A merged thread counts only when every member fingerprint is in `actFps`, as the coordinator replies `rejected` only then.
 * No usable `since` closes nothing.
 */
export function declineClosedFingerprints(resolvedGateThreads, since, actFps) {
  const closed = new Set();
  if (!Number.isFinite(since)) return closed;
  for (const { fps, repliedAt } of resolvedGateThreads ?? []) {
    if (repliedAt.some((t) => t > since) && fps.every((fp) => actFps.has(fp))) fps.forEach((fp) => closed.add(fp));
  }
  return closed;
}

// ---------------------------------------------------------------------------
// Deferral comment target for deferred findings (GATE-EXEC-DEFERRAL-RECORD)
// ---------------------------------------------------------------------------
//
// A judge `defer` disposition (judge-pass.mjs's relevance defer) is recorded as ONE
// batched comment per tool run on the linked spec issue (the configured
// tracker is GitHub and the PR has exactly one closing issue reference). A PR
// target posts no comment (with no closing reference, a lone `Refs #N [slice: <id>]` line names issue N): a folded deferral is recorded by its Details marker, one without a thread by its visible body entry, a stamped
// thread by its thread marker (issue=<pr>) plus resolving reply. No tool creates an
// issue here.

// A finding's summary/angle is untrusted free text. The comment body is
// guarded by commentIssue's guardCommentBodyNoIssuePrIds and renders through
// formatDeferredFindingEntry, which strips a literal leading `#` off a bare
// digit token rather than entity-encoding it: entity-encoding still decodes
// back to a bare `#` immediately followed by digits under the guard's own
// decode-aware scan, but stripping the `#` means no decode path can ever
// reassemble one, and it makes GitHub's own auto-linker a non-issue too
// (auto-link syntax requires the leading `#`).
//
// ponytail: this strips only a literal `#` before digits, not the guard's
// full HTML-entity decode surface (e.g. `&num;123`). That input is
// unreachable from reviewer-authored finding prose; if it ever occurs the
// guard still fail-closes the defer pass rather than leaking silently.
//
// Runs on the RAW summary/angle text, before sanitizeInline/sanitizeCodeSpan
// (which emit their own numeric character references that a bare-id strip
// would corrupt) — see neutralizeBareIssuePrIds in
// @dev-loops/core/github/comment-id-guard, the shared implementation this
// and the fan-in consolidation seam both use.

function formatDeferredFindingEntry({ fingerprint, severity, angle, summary, refUrl }) {
  const detail = typeof summary === "string" && summary.trim().length > 0
    ? escapeProse(neutralizeBareIssuePrIds(summary.trim()))
    : (typeof refUrl === "string" && refUrl.trim().length > 0
      ? neutralizeBareIssuePrIds(refUrl.trim())
      : "(no summary recorded)");
  const safeAngle = sanitizeCodeSpan(neutralizeBareIssuePrIds(angle));
  return `- \`${sanitizeCodeSpan(fingerprint)}\` **${sanitizeInline(normalizeSeverity(severity))}** (\`${safeAngle}\`): ${detail}`;
}

export const DEFERRED_SUMMARY_MARKER = "<!-- dev-loops:deferred-summary -->";

// The one definition of the second line: the builder writes it and isDeferralCommentFromPr matches it.
const deferralSourceLine = (repo, pr) => `Gate findings deferred from https://github.com/${repo}/pull/${pr} (recorded as a comment; no issue is created for a deferred finding):`;

export function buildDeferredFindingsComment({ repo, pr, entries }) {
  // The body can land on the PR conversation, so neutralize @copilot / /copilot like the sibling PR-surface renderers.
  return sanitizeCopilotSummonTokens([
    // Machine marker: isGateMachineArtifactBody excludes this comment from PR-comment scans.
    DEFERRED_SUMMARY_MARKER,
    deferralSourceLine(repo, pr),
    "",
    ...entries.map(formatDeferredFindingEntry),
  ].join("\n"));
}

// True for a deferral comment body that names `pr` as its source (the first line is the marker, the second names the PR).
export const isDeferralCommentFromPr = (body, { repo, pr }) => typeof body === "string"
  && body.startsWith(DEFERRED_SUMMARY_MARKER)
  && body.split(/\r?\n/)[1]?.toLowerCase() === deferralSourceLine(repo, pr).toLowerCase();

/**
 * Resolve the comment target for a round's deferred findings. The target is
 * the PR's linked spec issue when `trackerProvider` is `github` and the PR has
 * exactly one closing issue reference in this repo; otherwise it is the PR
 * itself (more than one, a cross-repo reference, or a tracker other than
 * GitHub). With no closing reference, a lone `Refs #N [slice: <id>]` line
 * names issue N. Never creates anything. Returns `{ target, fromClosing }`:
 * the target number and whether it came from the closing relationship.
 */
export async function resolveDeferralCommentTarget(
  { repo, pr, trackerProvider = "github" },
  { env = process.env, ghCommand = "gh", run = defaultRunChild } = {},
) {
  const prTarget = { target: pr, fromClosing: false };
  if (trackerProvider !== "github") return prTarget;
  const view = await ghJson(
    ["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences", "--json", "body"],
    { env, ghCommand, runChild: run },
  );
  const refs = Array.isArray(view?.closingIssuesReferences) ? view.closingIssuesReferences : [];
  // No closing relationship: a lone `Refs #N [slice: <id>]` line names issue N (the ADR 3893 selector).
  if (refs.length === 0) return { target: selectPrClosingIssue({ body: view?.body }) ?? pr, fromClosing: false };
  if (refs.length !== 1) return prTarget;
  const [ref] = refs;
  const owner = ref?.repository?.owner?.login;
  const name = ref?.repository?.name;
  // A reference with no repository data is treated as foreign (fail closed to the PR).
  const sameRepo = Boolean(owner && name) && `${owner}/${name}`.toLowerCase() === repo.toLowerCase();
  return sameRepo && Number.isInteger(ref?.number) && ref.number > 0 ? { target: ref.number, fromClosing: true } : prTarget;
}

const releaseRecovery = (issue, bodyCloses) => (bodyCloses
  ? `edit the PR body with scripts/github/edit-pr.mjs so it holds one "Refs #${issue} [slice: <id>]" line and no closing keyword, then run the same gate command again`
  : `remove the manual issue link from the PR, then run the same gate command again`);

/**
 * Release the PR's closing reference to the deferral target (ADR 3892; a last slice keeps it, ADR 4122): rewrite the body read just now so it no
 * longer closes `issue`, then reread GitHub's closing relationship. Returns `closingRelationship`
 * `{ issue, released, reason, recovery }`; it writes nothing when the rewritten body would not resolve to `issue`
 * through the selectPrClosingIssue rule.
 */
async function releaseDeferralClosingRef({ repo, pr, issue }, { env, ghCommand, run }) {
  const read = () => ghJson(["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences", "--json", "body"], { env, ghCommand, runChild: run });
  const before = await read();
  if (typeof before?.body !== "string") {
    return { issue, released: false, reason: `the PR body could not be read for pull request ${pr}`, recovery: releaseRecovery(issue, true) };
  }
  const body = before.body;
  // ADR 4122: a PR with no Non-goals reopen line naming the issue is its last slice; it keeps its closing reference and merge-pr records the deferred findings on the release issue.
  if (!prBodyReopensIssue(body, issue)) {
    return { issue, released: false, reason: `the PR is the last slice of issue ${issue} (no Non-goals reopen line names it), so it keeps its closing reference; merge-pr records the deferred findings on the milestone's release issue`, recovery: null };
  }
  const next = releaseClosingRefs(body, { ownRepo: repo, issue, pr });
  if (next !== body) {
    const left = closingRefs(next, repo);
    const keptKeyword = next.split("\n").find((line) => detectClosingKeyword(line))?.trim();
    if (left.length > 0 || detectClosingKeyword(next) || selectPrClosingIssue({ body: next }) !== issue) {
      const reason = left.length > 0
        ? `the PR body keeps a closing reference that the release does not rewrite: ${left.map((ref) => `${ref.repo || repo}#${ref.number}`).join(", ")}`
        : detectClosingKeyword(next)
          ? `the PR body keeps a closing keyword: ${keptKeyword ?? "(see the PR body)"}`
          : `the PR body would not hold exactly one Refs slice line for issue ${issue}`;
      return { issue, released: false, reason, recovery: releaseRecovery(issue, true) };
    }
    try {
      await coreEditPr({ repo, pr, body: next, addAssignees: [], removeAssignees: [] }, { env, ghCommand, run, currentBody: body });
    } catch (error) {
      return { issue, released: false, reason: error?.message ?? String(error), recovery: releaseRecovery(issue, true) };
    }
  }
  const after = await read();
  const linked = keepSameRepoClosingRefs(after, repo).closingIssuesReferences?.some((ref) => ref?.number === issue) === true;
  if (!linked) return { issue, released: true, reason: null, recovery: null };
  const bodyCloses = closingRefs(after?.body, repo).some((ref) => ref.repo === "" && ref.number === issue);
  return {
    issue,
    released: false,
    reason: bodyCloses ? `the PR body closes issue ${issue}` : `issue ${issue} is still linked to the PR outside its body (a manual issue link, or GitHub has not updated the link yet)`,
    recovery: releaseRecovery(issue, bodyCloses),
  };
}

// A listed fingerprint always renders as the LEADING token of a list bullet —
// `- \`<16hex>\` **<severity>** ...` (formatDeferredFindingEntry). Anchor to
// that exact line-start bullet shape (multiline `m`), never a bare
// backtick-wrapped 16-hex anywhere in the prose: a commit short-hash or an
// unrelated code span that happened to be exactly 16 lowercase-hex chars would
// otherwise be misread as an already-listed fingerprint and silently drop a
// deferred finding. Tightening the match can at worst list a duplicate
// (harmless dup entry), never drop one.
// Group 1 is the fingerprint; the whole match is the bullet line (merge-pr copies it into the release-issue comment, ADR 4122, ADR 4362).
export const LISTED_FINGERPRINT_RE = /^- `([0-9a-f]{16})`.*$/gm;

// The listed fingerprints plus whether a trusted deferral comment on the target names `pr` as its source
// (merge-pr's closing-ref refusal reads that source line, never another PR's comment).
async function fetchDeferralRecord(
  { repo, target, pr },
  { env = process.env, ghCommand = "gh", run = defaultRunChild } = {},
) {
  const fingerprints = new Set();
  let fromPr = false;
  const comments = await listIssueComments({ repo, pr: target }, { env, ghCommand, runChild: run });
  // ADR 0248: a marker comment from an untrusted author must not suppress a deferral
  // recording; dropping it can at worst list a duplicate entry.
  const isTrusted = await resolveTrustedEvidencePredicate(comments, { env, ghCommand, runChild: run });
  for (const comment of comments.filter(isTrusted)) {
    // Only a deferral comment (marker on its first line) counts; a bullet in any
    // other comment on a shared issue or PR must never suppress an entry.
    if (typeof comment?.body !== "string" || !comment.body.startsWith(DEFERRED_SUMMARY_MARKER)) continue;
    if (pr !== undefined && isDeferralCommentFromPr(comment.body, { repo, pr })) fromPr = true;
    for (const match of comment.body.matchAll(LISTED_FINGERPRINT_RE)) fingerprints.add(match[1]);
  }
  return { fingerprints, fromPr };
}

/**
 * Post a round's deferred findings as ONE batched comment on the linked spec
 * issue (resolveDeferralCommentTarget); a PR target posts nothing and every entry
 * counts as recorded: a stamped thread by its thread marker (`issue=<pr>`) and resolving reply, a folded
 * entry by its Details marker in the verdict body (a Deferred-group marker also carries `issue=<pr>`), a finding without a thread by its visible body entry and marker, so a caller's
 * `foldedFiled` counts those folded entries again on a rerun. Entries whose fingerprint the target
 * already lists are skipped; nothing is posted when none remain. Returns
 * `{ issueNumber, appendedFingerprints, closingRelationship? }` where `issueNumber` is the target's
 * number (an issue or the PR). A target that came from the closing relationship is released after the
 * comment only when a Non-goals reopen line in the PR body names it: the PR body then stops closing it and `closingRelationship`
 * reports the reread (ADR 3892). Otherwise the PR keeps its closing reference and `closingRelationship` reports released false
 * with the last-slice reason (ADR 4122). Dependencies are injectable for tests;
 * `commentIssue` defaults to the sanctioned core wrapper, never a raw `gh`.
 */
export async function commentDeferredFindings(
  { repo, pr, entries, trackerProvider = "github" },
  { env = process.env, ghCommand = "gh", run = defaultRunChild, commentIssue = coreCommentIssue } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("commentDeferredFindings: entries must be a non-empty array");
  }
  const { target, fromClosing } = await resolveDeferralCommentTarget({ repo, pr, trackerProvider }, { env, ghCommand, run });
  // A PR target needs no comment: a stamped thread is recorded by its thread marker (issue=<pr>)
  // and resolving reply, a finding without a thread by its body entry (folded or visible), so every entry counts as recorded.
  if (target === pr) {
    return { issueNumber: target, appendedFingerprints: new Set(entries.map((entry) => entry.fingerprint)) };
  }
  const { fingerprints: listed, fromPr } = await fetchDeferralRecord({ repo, target, pr }, { env, ghCommand, run });
  const fresh = entries.filter((entry) => !listed.has(entry.fingerprint));
  // A closing target needs a durable record naming THIS PR before its closing reference goes: another PR's comment that
  // lists the same fingerprints does not satisfy merge-pr's source-line check, so a source-only comment (no bullets) is posted.
  if (fresh.length > 0 || (fromClosing && !fromPr)) {
    await commentIssue(
      { repo, issue: target, body: buildDeferredFindingsComment({ repo, pr, entries: fresh }) },
      { env, ghCommand, run },
    );
  }
  const result = { issueNumber: target, appendedFingerprints: new Set(fresh.map((entry) => entry.fingerprint)) };
  // A slice-line target holds no closing reference to release.
  if (!fromClosing) return result;
  // The comment precedes the body write: the reread must list every fingerprint before the closing reference goes (ADR 3892).
  const { fingerprints: confirmed, fromPr: confirmedFromPr } = await fetchDeferralRecord({ repo, target, pr }, { env, ghCommand, run });
  const missing = entries.filter((entry) => !confirmed.has(entry.fingerprint));
  if (missing.length > 0 || !confirmedFromPr) {
    const gap = missing.length > 0 ? `does not list ${missing.map((entry) => entry.fingerprint).join(", ")}` : "does not name this PR as its source";
    throw new Error(`commentDeferredFindings: the deferral comment on issue ${target} ${gap}, so the PR body keeps its closing reference. Recovery: run the same gate command again.`);
  }
  result.closingRelationship = await releaseDeferralClosingRef({ repo, pr, issue: target }, { env, ghCommand, run });
  return result;
}

// ---------------------------------------------------------------------------
// Rendering (finding lines, inline comments, body-filed blocks)
// ---------------------------------------------------------------------------

// One deterministic single-line rendering of severity/angle/
// summary for body-filed blocks (folded lists) and, blockquoted by the caller,
// non-locatable blocks. The inline thread uses renderInlineCommentBody. `severity` is normalized (legacy spelling
// renders under its canonical name) AND sanitized with sanitizeInline, not
// sanitizeCodeSpan: it renders bare ("**${severity}**", not in a code span),
// and sanitizing it also blocks a newline from escaping a blockquote the
// caller wraps around it. angle keeps
// sanitizeCodeSpan (it is in a code span); summary already uses
// sanitizeInline. normalizeSeverity alone does not neutralize hostile
// characters, so it is applied in addition to, never instead of,
// sanitizeInline.
// The defer target and judge reason that follow a rendered disposition: ` (follow-up N) - <reason>` (no `#`: the issue-id guard refuses a bare id in a posted body).
// The reason loses every `judge:` token, so the last ` judge: <word>` on a line stays the genuine disposition
// (the inline-header parser reads the greedy last match; the legacy suffix parser never matches a detail-bearing line).
export function renderJudgeDetail({ judgeReason, followUpIssueNumber }) {
  const target = Number.isInteger(followUpIssueNumber) && followUpIssueNumber > 0 ? ` (follow-up ${followUpIssueNumber})` : "";
  const reason = typeof judgeReason === "string" && judgeReason.trim().length > 0
    ? ` - ${escapeProse(neutralizeBareIssuePrIds(judgeReason)).replace(/judge:/gi, "judge -")}`
    : "";
  return `${target}${reason}`;
}

export function renderFindingLine({ severity, angle, summary, judgeDisposition, judgeReason, followUpIssueNumber, remedyKind }) {
  const safeSeverity = sanitizeInline(normalizeSeverity(severity));
  const judgeSuffix = typeof judgeDisposition === "string" && judgeDisposition.trim().length > 0
    ? ` — judge: ${sanitizeInline(judgeDisposition)}${renderJudgeDetail({ judgeReason, followUpIssueNumber })}${renderEvidenceOnlyLabel({ judgeDisposition, remedyKind })}`
    : "";
  return `**${safeSeverity}** (\`${sanitizeCodeSpan(angle)}\`): ${escapeProse(summary).replace(/judge:/gi, "judge -")}${judgeSuffix}`;
}

function hasRecommendation(finding) {
  return typeof finding.recommendation === "string" && finding.recommendation.trim().length > 0;
}

// The inline header's own field separator is ` · judge: ` (U+00B7 MIDDLE DOT).
// A reviewer-supplied `angle` is untrusted free text at the same trust
// boundary as the summary, and escapeProse leaves both the middle dot and the
// literal `judge:` intact, so an angle ending in ` · judge: reject` would
// render a header parseRenderedJudgeDisposition reads as a genuine
// disposition — close-gate-findings tier 3 would then reject-close an
// answered question with no recorded disposition (ADR 0088's non-goal). The
// middle dot is the separator's structural character, so every spelling of it
// in a rendered angle is replaced by a token the renderer shows as plain text.
// Entity spellings must be replaced too, never left encoded: escapeProse does
// not escape `&`, so an entity spelling would survive to the rendered header
// and decode back to the separator outside a code span. The raw comment body
// is what the parser reads, so one substitution closes the parse side and the
// rendered side together. An angle carrying no middle dot (every configured
// angle name) renders byte-identically to before.
const HEADER_SEPARATOR_TOKEN = "[middot]";
// Decimal, hex and named spellings of U+00B7. A numeric reference may omit its
// trailing semicolon (the HTML legacy rule), so a numeric match additionally
// requires the next character not to continue the number.
const MIDDLE_DOT_ENTITY_RE = /&(?:#0*183(?!\d);?|#x0*b7(?![\da-f]);?|middot;)/giu;

function neutralizeHeaderSeparator(angle) {
  return angle.replace(MIDDLE_DOT_ENTITY_RE, HEADER_SEPARATOR_TOKEN).replace(/\u00b7/g, HEADER_SEPARATOR_TOKEN);
}

// Code-like content: multi-line text, a shell prompt, or braces. A bare `;` or
// `()` is common in prose that names a call, so neither counts.
const LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029]/;
function isCodeLike(text) {
  return LINE_BREAK_RE.test(text.trim()) || /^\s*[$>]\s/.test(text) || /[{}]/.test(text);
}

// The details block shares one budget well under GITHUB_COMMENT_MAX_CHARS
// (65536): one oversized inline body would make GitHub reject the whole
// round's review. A field above its share is cut and marked.
const DETAILS_TOTAL_MAX_CHARS = 30000;
const DETAILS_FIELD_MAX_CHARS = 8000;
// Applied to the text as rendered (already escaped or entity-encoded), so the
// budget bounds the output length. fenceCode's encoding is idempotent.
// Prose keeps raw `<` inside code spans, so a slice must never end inside one:
// an unclosed span would render its content as HTML. A span still open at the
// slice end is dropped whole.
function dropOpenCodeSpan(text) {
  let open = null;
  for (const run of text.matchAll(/`+/g)) {
    if (open === null) open = { start: run.index, length: run[0].length };
    else if (run[0].length === open.length) open = null;
  }
  return open === null ? text : text.slice(0, open.start).trimEnd();
}

function boundDetailsText(text, fieldCount, { prose = false } = {}) {
  const max = Math.min(DETAILS_FIELD_MAX_CHARS, Math.floor(DETAILS_TOTAL_MAX_CHARS / fieldCount));
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return `${prose ? dropOpenCodeSpan(head) : head} [cut]`;
}

// Entity-encodes comment delimiters so untrusted text cannot forge a marker.
function encodeCommentDelimiters(text) {
  return text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
}

// Fence longer than any backtick run in the untrusted content, so the content
// cannot close the block. Every line is indented so no content line starts at
// column 0, where line-anchored marker and field regexes read. Lines split on
// every line terminator the m-flag `^` honors, and comment delimiters are
// entity-encoded so a forged marker cannot start inside the block.
function fenceCode(text) {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [`  ${fence}`, ...text.trim().split(LINE_BREAK_RE).map((line) => `  ${encodeCommentDelimiters(line)}`), `  ${fence}`];
}

// The severity dot: the label of a human-mode text and the collapsed block both use it. An unknown severity has none.
export const SEVERITY_EMOJI = Object.freeze({
  high: "🔴",
  medium: "🟠",
  low: "🟡",
  nit: "⚪",
  question: "🔵",
});

const HUMAN_LEADS = { high: "High (blocking):", medium: "Medium:", low: "Low:", nit: "Nit:", question: "Question:" };

// The label a human-mode text opens with: the severity dot and the bold severity word, or null for a severity with no lead.
export const humanLeadLabel = (severity) => (Object.hasOwn(HUMAN_LEADS, severity) ? `${SEVERITY_EMOJI[severity]} **${HUMAN_LEADS[severity]}**` : null);
export const stripHumanLead = (summary) => String(summary).replace(/^\s*(?:blocking|suggestion|nit|question):\s*/iu, "");

// Prose of one human-mode sentence: the text cut at its cap (a cut remainder stays in the ledger), ended with a full stop and prose-escaped.
export const humanSentence = (text, cap) => {
  const cut = cutAtSentence(String(text).replace(/\s+/g, " "), cap).text;
  return escapeProse(/[.!?…]$/u.test(cut) ? cut : `${cut}.`);
};

// A fix sentence, or null when the cap leaves only the ellipsis (an oversized fenced block collapses to one code span with no cut point).
const humanFixSentence = (text) => {
  const sentence = humanSentence(text, RECOMMENDATION_CAP);
  return sentence === "…" ? null : sentence;
};

// A recommendation that is exactly one fenced code block replaces the anchored line: its content as a suggestion block, else null.
function parseSuggestionBlock(recommendation) {
  const match = /^(([`~])\2{2,})[^\n]*\n([\s\S]*?)\n?\1\2*[ \t]*$/.exec(String(recommendation).trim());
  if (!match || match[3].trim() === "" || match[3].split(LINE_BREAK_RE).some((line) => line.trimStart().startsWith(match[1]))) return null;
  const code = match[3];
  // One inline body must stay under GitHub's comment limit, so an oversized block falls back to the capped plain sentence.
  if (code.length > DETAILS_FIELD_MAX_CHARS) return null;
  // The author commits this text as written: encoding or wrapping would change it, and a column-0 line must not read as a judge header.
  if (wrapOperatorOwnedPhrases(encodeCommentDelimiters(code)) !== code || code.split(LINE_BREAK_RE).some((line) => parseRenderedJudgeDisposition(line) !== null)) return null;
  const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)));
  return [`${fence}suggestion`, ...code.split(LINE_BREAK_RE), fence];
}

// The visible text of a human-mode inline comment: problem and failing case, then the suggested fix. Nothing collapses.
function renderHumanInlineText(finding, members, severity, judgeWording) {
  const suggestion = hasRecommendation(finding) && Number.isInteger(finding.line) ? parseSuggestionBlock(finding.recommendation) : null;
  const failingCase = typeof finding.failingCase === "string" && finding.failingCase.trim().length > 0 ? finding.failingCase : null;
  // A failing case is a fenced block only when it holds a line break; a one-line case stays a sentence.
  const codeLike = failingCase !== null && LINE_BREAK_RE.test(failingCase.trim());
  // The judge's wording replaces the reviewer's problem and fix; it is one text for the whole cluster, so no further member adds a sentence.
  const useJudge = judgeWording && [finding.judgeDetail, finding.judgeFix].every((text) => typeof text === "string" && text.trim().length > 0);
  const problems = [humanSentence(useJudge ? finding.judgeDetail : stripHumanLead(finding.summary), PROBLEM_CAP)];
  if (failingCase !== null && !codeLike) problems.push(humanSentence(failingCase, PROBLEM_CAP));
  const fixSource = useJudge ? finding.judgeFix : finding.recommendation;
  const fixes = (useJudge || hasRecommendation(finding)) && suggestion === null ? [humanFixSentence(fixSource)] : [];
  // A defectKey merge can join different summaries: each further member adds its own problem and fix.
  const renderedSummaries = new Set([normalizeFindingSummary(finding.summary)]);
  for (const member of useJudge ? [] : members) {
    const normalized = normalizeFindingSummary(member.summary);
    if (renderedSummaries.has(normalized)) continue;
    renderedSummaries.add(normalized);
    problems.push(humanSentence(stripHumanLead(member.summary), PROBLEM_CAP));
    if (hasRecommendation(member)) fixes.push(humanFixSentence(member.recommendation));
  }
  for (let i = fixes.length - 1; i >= 0; i -= 1) if (fixes[i] === null) fixes.splice(i, 1);
  // An unknown severity keeps the Problem label so the escaped summary never starts at column 0.
  const lines = [`${humanLeadLabel(severity) ?? "**Problem:**"} ${problems.join(" ")}`];
  if (codeLike) lines.push("", ...fenceCode(boundDetailsText(wrapOperatorOwnedPhrases(encodeCommentDelimiters(failingCase)), 1)));
  if (fixes.length > 0 || suggestion !== null) {
    lines.push("", `**Suggested fix:**${fixes.length > 0 ? ` ${fixes.join(" ")}` : ""}`, ...(suggestion ?? []));
  }
  return lines;
}

// humanLead: the human-mode layout. The header line moves into a hidden comment block; the visible text is a bold severity lead, the problem and failing case, a blank line and the suggested fix.
// judgeWording (human layout): the poster sets it when the comment is the only inline comment of its judged cluster, so the judge's problem and fix replace the reviewer's text.
export function renderInlineCommentBody(finding, { round, humanLead = false, judgeWording = false }) {
  // Normalized ONCE and reused for both the marker and the header: a legacy-spelled severity must never
  // render its retired spelling here while its own marker parses back as the
  // canonical one.
  const severity = /** @type {string} */ (normalizeSeverity(finding.severity));
  // A merged comment (see mergeSameDefectFindings) carries one marker per
  // member so every member's fingerprint stays suppressible; the primary's
  // marker is first, which is the one FINDING_MARKER_RE and the thread
  // reconciliation read. `ov=1` rides each member's own explicit
  // operator-visibility signal. Members of a keyless merge share one
  // fingerprint, so the primary's own member entry is skipped by its
  // fingerprint, severity and angle, never by fingerprint alone.
  const members = Array.isArray(finding.mergedFindings) ? finding.mergedFindings : [finding];
  const markers = [];
  const primaryKey = `${fingerprintFinding(finding)}|${finding.severity}|${finding.angle}`;
  let primarySkipped = false;
  for (const member of members === finding.mergedFindings ? [finding, ...members] : [finding]) {
    const fp = fingerprintFinding(member);
    if (member !== finding && !primarySkipped && `${fp}|${member.severity}|${member.angle}` === primaryKey) {
      primarySkipped = true;
      continue;
    }
    markers.push(buildFindingMarker({
      fp,
      severity: member === finding ? severity : normalizeSeverity(member.severity),
      angle: member.angle,
      round,
      operatorVisible: member.operatorVisible === true,
    }));
  }
  const angles = [...new Set(members.map((member) => neutralizeHeaderSeparator(escapeProse(member.angle))))].join(", ");
  const judge = typeof finding.judgeDisposition === "string" && finding.judgeDisposition.trim().length > 0
    ? ` · judge: ${sanitizeInline(finding.judgeDisposition)}${renderJudgeDetail(finding)}${renderEvidenceOnlyLabel(finding)}`
    : "";
  const header = `**${sanitizeInline(severity)}** · ${angles}${judge}`;
  // The hidden header block keeps the agent-facing data, so the human layout needs no collapsed block.
  if (humanLead) {
    return sanitizeCopilotSummonTokens([...markers, "<!--", encodeCommentDelimiters(header).replaceAll(">", "&gt;"), "-->", ...renderHumanInlineText(finding, members, severity, judgeWording)].join("\n"));
  }
  const lines = [...markers, header];
  // File and line references render as inline code right under the header.
  // The line ref belongs to the first file, the anchor the comment sits on.
  const refFiles = Array.isArray(finding.files) && finding.files.length > 0
    ? finding.files
    : typeof finding.file === "string" && finding.file.length > 0 ? [finding.file] : [];
  const lineRef = Number.isInteger(finding.line) ? `:${finding.line}` : "";
  lines.push(...(refFiles.length > 0 ? [refFiles.map((f, i) => `\`${sanitizeCodeSpan(f)}${i === 0 ? lineRef : ""}\``).join(", ")] : []));
  // The visible part is condensed: one short Problem and one short Fix. A cut
  // field keeps its capped text visible and only the remainder goes under
  // Details; the failing case lives wholly under Details. Nothing visible repeats.
  const hiddenFields = [];
  const remainderOf = (full, visible) => {
    const shown = visible.endsWith("…") ? visible.slice(0, -1) : visible;
    return String(full).trim().slice(shown.length).trim();
  };
  const capped = (text, cap, label) => {
    const result = cutAtSentence(text, cap);
    if (result.cut) hiddenFields.push({ label: `${label} (continued)`, text: remainderOf(text, result.text) });
    return escapeProse(result.text);
  };
  const fixText = (text, label) => capped(String(text).replace(/\s+/g, " "), RECOMMENDATION_CAP, label);
  lines.push(`**Problem:** ${capped(finding.summary, PROBLEM_CAP, "Problem")}`);
  if (hasRecommendation(finding)) {
    lines.push(`**Fix:** ${fixText(finding.recommendation, "Fix")}`);
  }
  if (typeof finding.failingCase === "string" && finding.failingCase.trim().length > 0) {
    hiddenFields.push({ label: "Failing case", text: finding.failingCase, code: isCodeLike(finding.failingCase) });
  }
  // A defectKey merge can join different summaries: each further distinct
  // member adds its own Problem and Fix line, labelled with its angle. An
  // identical-summary merge adds nothing here.
  const renderedSummaries = new Set([normalizeFindingSummary(finding.summary)]);
  for (const member of members) {
    const normalized = normalizeFindingSummary(member.summary);
    if (renderedSummaries.has(normalized)) continue;
    renderedSummaries.add(normalized);
    const angle = neutralizeHeaderSeparator(escapeProse(member.angle));
    lines.push(`**Problem (${angle}):** ${capped(member.summary, PROBLEM_CAP, `Problem (${angle})`)}`);
    if (hasRecommendation(member)) {
      lines.push(`**Fix (${angle}):** ${fixText(member.recommendation, `Fix (${angle})`)}`);
    }
  }
  if (hiddenFields.length > 0) {
    lines.push("<details><summary>Details</summary>", "");
    for (const field of hiddenFields) {
      const rendered = field.code ? wrapOperatorOwnedPhrases(encodeCommentDelimiters(field.text)) : escapeProse(field.text);
      const text = boundDetailsText(rendered, hiddenFields.length, { prose: !field.code });
      // Prose stays on the label line so untrusted text never starts at column 0
      // (it could otherwise forge the header parseRenderedJudgeDisposition reads).
      lines.push(...(field.code ? [`**${field.label}:**`, ...fenceCode(text)] : [`**${field.label}:** ${text}`]), "");
    }
    lines.push("</details>");
  }
  return sanitizeCopilotSummonTokens(lines.join("\n"));
}

// Every content line after the marker is blockquoted: load-bearing. The
// evidence checker's marker parser strips markdown headers/bold but not a
// leading "> ", so no finding line can ever match its own line-start
// gate:/head sha:/verdict:/summary: field regex — these blocks share a body
// with the genuine verdict fields.
//
// A body-filed finding never gets a resolvable thread. Its marker carries
// disposition=deferred only when the judge disposed its cluster `defer`;
// severity and round never stamp it.
//
// buildNonLocatableFindingMarker is factored out on its own (GATE-COMMENT-SINGLE-SURFACE):
// upsert-checkpoint-verdict.mjs's grouped findings table is now the sole
// VISIBLE carrier of a body-filed finding's text, but this invisible
// marker's fingerprint+disposition=deferred stamp is still load-bearing for
// GATE-EXEC-FINDING-THREADS (collectSuppressedFingerprints, and
// isFileableDeferral/isDeferredAtRound's follow-up-issue tracking, all read
// it back off the posted review body) — removing the now-redundant
// human-readable duplicate must never also drop this marker.
export function buildNonLocatableFindingMarker(finding, { round, issue }) {
  const fp = fingerprintFinding(finding);
  const severity = /** @type {string} */ (normalizeSeverity(finding.severity));
  // A nit or high member gets no stamp: those severities are never deferred (GATE-EXEC-THREAD-DISPOSITION).
  const stamp = isDeferredAtRound(finding.judgeDisposition) ? "deferred" : undefined;
  const disposition = severity === "nit" || severity === "high" ? undefined : stamp;
  // Carry the operator-visibility signal onto the marker (ov=1 only when
  // true) so a later reader (the folded-filing pass, close-gate-findings.mjs)
  // can decide fileability without re-reading the ephemeral ledger. Backward
  // compatible: omitted when false/absent, exactly like renderInlineCommentBody.
  return buildFindingMarker({ fp, severity, angle: finding.angle, round, operatorVisible: finding.operatorVisible === true, disposition, issue });
}

// Verdict-body visibility (GATE-COMMENT-INLINE-SEVERITY-FLOOR): a finding the
// judge disposed `act`, a `question`, an unrecognized severity, one at a blocking severity, a deferred `medium`, or
// a rejected finding of a safety-floor angle, is always visible. A
// finding with no judge disposition keeps the severity rule: at or above the
// inline floor is visible. Every other finding folds into the Details block.
const SAFETY_FLOOR_ANGLES = ["threat-model", "renderer-security", "input-validation"];
export function isVisibleFinding(finding, { floor, blockingSeverities = [] }) {
  if (finding.judgeDisposition === "act") return true;
  const severity = normalizeSeverity(finding.severity);
  // A question never folds (it stays visible; a judge-deferred one closes through the deferral close) and an unrecognized severity fails open.
  if (severity === "question" || !SEVERITY_ORDER.includes(severity)) return true;
  if (blockingSeverities.some((s) => normalizeSeverity(s) === severity)) return true;
  if (finding.judgeDisposition === "defer" && severity === "medium") return true;
  if (finding.judgeDisposition === "reject" && SAFETY_FLOOR_ANGLES.includes(baseAngleName(String(finding.angle ?? "")).toLowerCase())) return true;
  return !finding.judgeDisposition && !isBelowInlineFloor(finding.severity, floor);
}

const FOLD_GROUPS = ["Deferred", "Rejected", "Not judged"];
function foldGroupOf(finding) {
  if (finding.judgeDisposition === "defer") return "Deferred";
  if (finding.judgeDisposition === "reject") return "Rejected";
  return "Not judged";
}

// The verdict body's ONE collapsed Details block: the folded findings grouped
// by judge disposition, then the clean-angle roster line. Each folded entry
// pairs an invisible marker (buildNonLocatableFindingMarker, the same shape a
// body-filed finding renders) with a `file:line + summary` bullet, so
// GATE-EXEC-FINDING-THREADS' cross-round fingerprint suppression
// (collectSuppressedFingerprints, which reads own review bodies) still
// renders a folded finding exactly once across rounds. Markers stay at
// column 0 (FINDING_MARKER_RE/collectFingerprints are line-start anchored).
// Returns "" when there is nothing to fold and no roster.
export function renderVerdictDetailsBlock({ foldedFindings = [], cleanRosterLine = null, round, pr }) {
  const lines = [];
  for (const group of FOLD_GROUPS) {
    const members = foldedFindings.filter((f) => foldGroupOf(f) === group);
    if (members.length === 0) continue;
    lines.push(`**${group} (${members.length})**`);
    for (const finding of members) {
      const severity = /** @type {string} */ (normalizeSeverity(finding.severity));
      // A deferred entry links its deferral target: the recorded followUpIssueNumber, else the PR.
      const target = Number.isInteger(finding.followUpIssueNumber) && finding.followUpIssueNumber > 0 ? finding.followUpIssueNumber : pr;
      const issue = group === "Deferred" && severity !== "nit" && Number.isInteger(target) && target > 0 ? target : undefined;
      lines.push(buildNonLocatableFindingMarker(finding, { round, issue }));
      // Location prefix: files[0] gets the :line ref, absent files renders no prefix.
      const hasFile = Array.isArray(finding.files) && finding.files.length > 0;
      const lineRef = hasFile && Number.isInteger(finding.line) ? `:${finding.line}` : "";
      const locationPrefix = hasFile ? `\`${sanitizeCodeSpan(finding.files[0])}${lineRef}\` ` : "";
      lines.push(`- ${locationPrefix}${renderFindingLine({ ...finding, severity })}`);
    }
    lines.push("");
  }
  if (cleanRosterLine) lines.push(cleanRosterLine);
  if (lines.length === 0) return "";
  lines.unshift("<details>", "<summary>Details</summary>", "");
  lines.push("</details>");
  return sanitizeCopilotSummonTokens(lines.join("\n"));
}

// ---------------------------------------------------------------------------
// Out-of-diff detection (pulls/{n}/files patch walk)
// ---------------------------------------------------------------------------

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

// Build the set of "<path>:<line>" pairs GitHub will accept an inline (side
// RIGHT) review comment on: every context or added line inside a diff hunk. A
// removed-only ('-') line only exists on the old (LEFT) side and never
// advances the new-file line counter.
export function buildCommentableLineSet(files) {
  const set = new Set();
  for (const file of files) {
    const filename = typeof file?.filename === "string" ? file.filename : null;
    const patch = typeof file?.patch === "string" ? file.patch : null;
    if (!filename || !patch) continue;
    let newLine = null;
    for (const rawLine of patch.split("\n")) {
      const hunk = rawLine.match(HUNK_HEADER_RE);
      if (hunk) {
        newLine = Number(hunk[1]);
        continue;
      }
      if (newLine === null) continue;
      if (rawLine.startsWith("+") || rawLine.startsWith(" ")) {
        set.add(`${filename}:${newLine}`);
        newLine += 1;
      }
      // '-' (old-file-only) and '\' (no-newline marker) do not advance the
      // new-file line counter.
    }
  }
  return set;
}

export function isLocatableFinding(finding, commentableSet) {
  // hasLocatableShape (@dev-loops/core/loop/gate-fanin) is the shared shape
  // floor every producer/consumer of the locatable/non-locatable distinction
  // uses; this adds the one thing only a caller holding the diff can check —
  // whether that file:line actually falls inside it.
  if (!hasLocatableShape(finding)) return false;
  return commentableSet.has(`${resolveFindingFile(finding)}:${finding.line}`);
}

// ---------------------------------------------------------------------------
// Ledger read + validate
// ---------------------------------------------------------------------------

export const PRIOR_ITEM_STATUSES = Object.freeze(["addressed", "not_addressed", "not_checked"]);
// The words a posted review shows for an earlier item (ADR 4162); the ledger and the JSON output keep the raw status.
export const PRIOR_ITEM_STATUS_LABELS = Object.freeze({ addressed: "addressed", not_addressed: "still open", not_checked: "not checked" });

/**
 * The `priorItems` of a ledger (the earlier items of a `review` round, or of an inline `draft_gate` or `pre_approval_gate` round, and
 * their status). Tolerant by design: no content refuses a round, so a non-array gives [] and an entry without a string id is dropped; an unknown status reads as `not_checked`.
 * @returns {Array<{ id: string, status: string, evidence?: string, summary?: string }>}
 */
export function normalizePriorItems(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const items = [];
  for (const entry of raw) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const text = (value) => (typeof value === "string" ? value.trim() : "");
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
export async function readGateFindingsLedger(ledgerPath, { errorFactory = (message) => new Error(message), requireSeal = false } = {}) {
  const fail = (message) => errorFactory(message);
  let raw;
  try {
    raw = await readSealed(ledgerPath, { requireSeal });
  } catch (err) {
    if (err?.code === OUT_OF_BAND_WRITE) throw err;
    throw fail(`Cannot read gate findings ledger "${ledgerPath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed;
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
  let repoSlug;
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
  findings.forEach((f, i) => {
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
      f.files.forEach((entry, j) => {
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
  const normalizedFindings = findings.map((f) => (
    Array.isArray(f.files) ? { ...f, files: f.files.map((entry) => entry.trim()) } : f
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
    && (!Array.isArray(verifiedItems) || verifiedItems.some((item) => typeof item !== "string" || item.trim().length === 0))) {
    throw fail(`Gate findings ledger "${ledgerPath}" "verifiedItems" must be an array of non-empty strings`);
  }
  // The writer emits only these modes; a drifted value would silently skip the fan-out judge-coverage refusal.
  if (parsed.executionMode !== undefined && parsed.executionMode !== "inline_single_agent" && parsed.executionMode !== "fanout_fanin") {
    throw fail(`Gate findings ledger "${ledgerPath}" "executionMode" must be "inline_single_agent" or "fanout_fanin"`);
  }
  return {
    repo: repoSlug, pr, gate, headSha: fullHeadSha, verdict, findings: normalizedFindings, provenance,
    ...(typeof parsed.loggedAt === "string" ? { loggedAt: parsed.loggedAt } : {}),
    overallVerdict: overallVerdictRaw !== undefined ? overallVerdictRaw : null,
    executionMode: parsed.executionMode,
    // Unvalidated text: the poster collapses, wraps and length-checks it like the --inline-reason flag.
    ...(typeof parsed.inlineReason === "string" ? { inlineReason: parsed.inlineReason } : {}),
    ...(requireSeal ? { roundIdentity: parsed.roundIdentity } : {}),
    verifiedItems: verifiedItems === undefined ? [] : verifiedItems.map((item) => item.trim()),
    priorItems: normalizePriorItems(parsed.priorItems),
    ...(typeof parsed.followUpFromHead === "string" && parsed.followUpFromHead ? { followUpFromHead: parsed.followUpFromHead } : {}),
    // The record of --amend-text; its presence disqualifies the ledger as pre-approval closing evidence.
    ...(parsed.amendments !== undefined ? { amendments: parsed.amendments } : {}),
    prBodySha256: BODY_DIGEST_RE.test(parsed.prBodySha256) ? parsed.prBodySha256 : null,
    // Unvalidated: the tick poster compares its digest to the PR body's, so a malformed stamp never matches.
    specAuthority: parsed.specAuthority,
  };
}

// ---------------------------------------------------------------------------
// gh plumbing
// ---------------------------------------------------------------------------

// The one spelling of the reviews endpoint every reader shares (the path is
// exported separately for callers that also need a REST fallback URL).
export const prReviewsApiPath = (repo, pr) => `repos/${repo}/pulls/${pr}/reviews?per_page=100`;
export const prReviewsApiArgs = (repo, pr) => ["api", "--paginate", "--slurp", prReviewsApiPath(repo, pr)];

/** The PR's raw REST reviews (node_id, user, author_association, commit_id, body kept), for readers that pin one review. */
export async function listRestPrReviews({ repo, pr }, runtime) {
  return flattenPaginatedSlurp(await ghJson(prReviewsApiArgs(repo, pr), runtime));
}

export async function listPrReviews({ repo, pr }, { env, ghCommand, runChild }) {
  const payload = await ghJson(prReviewsApiArgs(repo, pr), { env, ghCommand, runChild });
  // A PENDING (unsubmitted) review must never feed round resolution or
  // fingerprint suppression any more than it may feed verdict evidence.
  return flattenPaginatedSlurp(payload)
    .filter(isSubmittedReview)
    .map((r) => ({
      id: Number.isInteger(r.id) ? r.id : null,
      body: r.body,
      submitted_at: r.submitted_at,
      author: typeof r?.user?.login === "string" && r.user.login.length > 0 ? r.user.login : null,
      // Trust inputs for filterTrustedRoundInputs (ADR 0248).
      user: r?.user ?? null,
      author_association: r?.author_association ?? null,
    }));
}

/**
 * Keep only the reviews/comments that may feed resolveGateRound (ADR 0248): a
 * trusted-association author (Copilot allowed) or the already-resolved viewer
 * login. Callers hold that login, so this adds no gh call.
 */
export function filterTrustedRoundInputs(items, viewerLogin) {
  return (items ?? []).filter((c) => isTrustedRestComment(c, { allowCopilot: true }) || (Boolean(viewerLogin) && c?.user?.login === viewerLogin));
}

/**
 * The one trust predicate for raw REST comments/reviews that feed gate evidence
 * (ADR 0248): trusted by association (maintainer or Copilot) or authored by the
 * authenticated viewer (the gate poster's own identity, which may be a bot).
 * The viewer lookup runs only when an untrusted candidate exists; a failed
 * lookup trusts by association only. With `runtime.requireViewer`, a failed
 * lookup throws a `viewer_lookup_failed` refusal instead, for a caller that
 * treats a missing verdict as permission to write.
 */
export async function resolveTrustedEvidencePredicate(candidates, runtime) {
  const trustedByAssociation = (c) => isTrustedRestComment(c, { allowCopilot: true });
  let viewerLogin = null;
  if (candidates.some((c) => !trustedByAssociation(c))) {
    try {
      viewerLogin = await resolveAuthenticatedLogin(runtime);
    } catch (cause) {
      if (runtime.requireViewer === true) {
        const error = new Error(`Viewer lookup failed (${cause.message}), so gate evidence posted by the viewer cannot be seen. Refusing to continue.`, { cause });
        error.code = "viewer_lookup_failed";
        error.recovery = "make `gh api user` return the login that posts gate verdicts (check it with `gh auth status`; an installation token such as GITHUB_TOKEN cannot read it), then rerun the command";
        throw error;
      }
      viewerLogin = null;
    }
  }
  return (c) => trustedByAssociation(c) || (viewerLogin !== null && c?.user?.login === viewerLogin);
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
 * whose gh read failed — so an audit consumer never overclaims a silently
 * failed review read, while every other caller keeps the fail-open default.
 */
export async function fetchGateEvidenceComments({ repo, pr }, { env, ghCommand, runChild = defaultRunChild, reportSurfaces = false } = {}) {
  const rawComments = await listIssueComments({ repo, pr }, { env, ghCommand, runChild });
  const surfaces = [];
  let reviewSurfaceRead = false;
  let rawReviews = [];
  try {
    rawReviews = flattenPaginatedSlurp(await ghJson(prReviewsApiArgs(repo, pr), { env, ghCommand, runChild }));
    reviewSurfaceRead = true;
  } catch {
    // Non-fatal: continue on the issue-comment stream alone.
  }
  const isTrusted = await resolveTrustedEvidencePredicate([...rawComments, ...rawReviews], { env, ghCommand, runChild });
  const comments = rawComments.filter(isTrusted);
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
export async function resolveDraftGateAdjustedRoundCount({ repo, pr, currentHeadSha, reviews, rawCount, effectiveCap }, runtime) {
  if (!Number.isInteger(rawCount) || (Number.isInteger(effectiveCap) && rawCount < effectiveCap)) return rawCount;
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

/**
 * Count unresolved GATE-AUTHORED review threads — threads whose first comment
 * was authored by the gate's own login (`login`) and carries a parseable
 * `dev-loops:finding` marker (any severity). This is the gate-close predicate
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
 * `threads` is the shape `fetchAllReviewThreads` (list-review-threads.mjs)
 * returns: `{ author, body, isResolved, ... }`.
 */
export function countUnresolvedGateAuthoredThreads(threads, login) {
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
 * gate-authored severity) so a refusal surface (ready-for-review.mjs) can
 * name a remedy specific to each reported blocking reason, instead of one
 * generic instruction that cannot clear every case: a judge-rejected
 * question is closed by a close-gate-findings rerun, not by fixer triage
 * (GATE-EXEC-FINDING-THREADS, ADR 0088), and a nit is never a fixer target
 * at all — it is closed by the disposition
 * pass (close-gate-findings.mjs) on a judge reject, a judge defer or an evidence-only judge act, unlike a defect severity, which the fixer
 * DOES triage (see gate-review-sub-loop-contract.md, SEVERITY_ORDER's
 * NON_DEFECT_SEVERITIES in gate-fanin.mjs). `total` always equals
 * countUnresolvedGateAuthoredThreads's own result for the SAME
 * threads/login — this only changes how the total is split, never the total
 * itself, so the two functions can never disagree on the count.
 */
export function countUnresolvedGateAuthoredThreadsBySeverity(threads, login) {
  if (!Array.isArray(threads)) {
    throw new Error(`countUnresolvedGateAuthoredThreadsBySeverity: threads must be an array, got ${typeof threads}`);
  }
  const loginKnown = typeof login === "string" && login.length > 0;
  let question = 0;
  let nit = 0;
  let other = 0;
  for (const thread of threads) {
    if (thread.isResolved) continue;
    if (loginKnown && thread.author !== login) continue;
    const marker = parseFindingMarker(thread.body);
    if (!marker) continue;
    if (marker.severity === "question") question += 1;
    else if (marker.severity === "nit") nit += 1;
    else other += 1;
  }
  return { total: question + nit + other, question, nit, other };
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
export function countUnresolvedGateAuthoredThreadsFromRawNodes(rawNodes, login = null) {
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
        ? firstComment.author.login
        : null,
      body: typeof firstComment?.body === "string" ? firstComment.body : "",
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
async function fetchUnresolvedGateThreadState({ repo, pr }, gh) {
  const login = await resolveAuthenticatedLogin(gh);
  const threads = await fetchAllReviewThreads({ repo, pr }, gh);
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
export async function fetchDraftGateEvidence({ repo, pr, headSha }, gh) {
  const comments = await fetchGateEvidenceComments({ repo, pr }, gh);
  const summary = summarizeGateReviewComments(comments).draft_gate;
  const markers = summarizeGateReviewCommentMarkers(comments, { headSha });
  const marker = markers.draft_gate;
  const preMarker = markers.pre_approval_gate;
  const draftGate = summary ? { ...summary, visible: true } : { visible: false };
  const anyHeadMarkers = summarizeGateReviewCommentMarkers(comments);
  // A clean marker at an earlier head may carry across a base-only merge (ADR 0186), recomputed from git facts.
  // CI and thread checks stay with the callers. Read-only: no carried-heads record is written here.
  const resolveMarker = async (gate, current) => {
    let resolved = current
      ? { ...current, visible: true, contractComplete: current.contractComplete === true }
      : { visible: false, contractComplete: false };
    if (current && headSha?.startsWith(current.headSha ?? "\0")) return resolved;
    const anyHead = anyHeadMarkers[gate];
    const candidate = anyHead ? { ...anyHead, visible: true, contractComplete: anyHead.contractComplete === true } : null;
    if (candidate) {
      // Only an actual carry replaces the marker: a non-carry candidate (e.g. an abbreviated-head legacy marker) must not
      // become the strict current-head marker.
      const carried = await carryFromPostedVerdict(candidate, {
        gate, repo, pr, currentHeadSha: headSha, repoRoot: gh.repoRoot ?? resolveRepoRoot(process.cwd()), env: gh.env,
        runJson: (args) => ghJson(args, { env: gh.env, ghCommand: gh.ghCommand, runChild: gh.runChild }), comments: [...comments],
      });
      if (carried.carriedFrom) resolved = carried;
    }
    return resolved;
  };
  const draftGateMarker = await resolveMarker("draft_gate", marker);
  const preApprovalGateMarker = await resolveMarker("pre_approval_gate", preMarker);
  const markerClean = (m) => Boolean(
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
  let unresolvedGateThreadCount;
  let unresolvedGateThreadBreakdown = { total: 0, question: 0, nit: 0, other: 0 };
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

export async function fetchPrFiles({ repo, pr }, { env, ghCommand, runChild }) {
  const payload = await ghJson(
    ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/files?per_page=100`],
    { env, ghCommand, runChild },
  );
  return flattenPaginatedSlurp(payload);
}

// ---------------------------------------------------------------------------
// The single visible gate surface: one PR review of type COMMENT
// ---------------------------------------------------------------------------

function parseReviewMutationResponse(payload) {
  const id = Number.isInteger(payload?.id) ? payload.id : null;
  const url = typeof payload?.html_url === "string" && payload.html_url.trim().length > 0
    ? payload.html_url.trim()
    : null;
  if (id === null) {
    throw new Error("Gate review mutation did not return a review id");
  }
  return { reviewId: id, reviewUrl: url };
}

/**
 * Create the round's ONE review: the verdict-marker body plus one inline
 * comment per locatable finding. GitHub 422s a COMMENT-event review with an
 * empty body, so the caller must always pass a rendered body.
 *
 * `event` defaults to "COMMENT" (draft_gate/pre_approval_gate's only submit
 * mode — GATE-COMMENT-SINGLE-SURFACE). The standalone `review` gate's
 * `pending` submit mode (GATE-REVIEW-SUBMIT-MODES) passes `event: null` so GitHub leaves the
 * review PENDING (author-only draft): a falsy `event` here — `null`, never
 * the parameter-default-triggering `undefined` — omits the `event` key from
 * the payload entirely, which is what the create-review API reads as "leave
 * pending" rather than submitting it.
 */
export async function createGateReview({ repo, pr, headSha, body, comments, allowedRefs, event = "COMMENT" }, { env, ghCommand, runChild = defaultRunChild }) {
  // ISSUE/PR-ID GUARD: refuse a verdict body or inline finding comment
  // that emits a raw issue/PR id (fail-closed) unless explicitly allowlisted.
  guardCommentBodyNoIssuePrIds(body, { ref: "gate verdict comment body", allowedRefs });
  for (const comment of comments ?? []) {
    guardCommentBodyNoIssuePrIds(comment?.body, { ref: "gate review inline finding comment", allowedRefs });
  }
  const payload = { commit_id: headSha, body, comments, ...(event ? { event } : {}) };
  const result = await runChild(
    ghCommand,
    ["api", "-X", "POST", `repos/${repo}/pulls/${pr}/reviews`, "--input", "-"],
    env,
    `${JSON.stringify(payload)}\n`,
  );
  try {
    assertGhSuccess(result, `gh api POST repos/${repo}/pulls/${pr}/reviews`);
  } catch (error) {
    // gh prints only the top-level message to stderr; the 422 detail is in the stdout body.
    throw Object.assign(error, { stdout: result.stdout ?? "" });
  }
  return parseReviewMutationResponse(parseJsonText(result.stdout, { label: "gh api pulls reviews (POST)" }));
}

/**
 * Correct an existing same-head gate review in place. Only the BODY is
 * mutable this way — GitHub has no endpoint to add inline comments to an
 * already-submitted review — which is exactly why the caller body-files every
 * still-unposted finding on the update path.
 */
export async function updateGateReview({ repo, pr, reviewId, body, allowedRefs }, { env, ghCommand, runChild = defaultRunChild }) {
  // ISSUE/PR-ID GUARD — see createGateReview.
  guardCommentBodyNoIssuePrIds(body, { ref: "gate verdict comment body", allowedRefs });
  const result = await runChild(
    ghCommand,
    ["api", "-X", "PUT", `repos/${repo}/pulls/${pr}/reviews/${reviewId}`, "--input", "-"],
    env,
    `${JSON.stringify({ body })}\n`,
  );
  assertGhSuccess(result, `gh api PUT repos/${repo}/pulls/${pr}/reviews/${reviewId}`);
  return parseReviewMutationResponse(parseJsonText(result.stdout, { label: "gh api pulls reviews (PUT)" }));
}

/**
 * Find the authenticated caller's own PENDING (author-only draft) review on
 * this PR. GitHub allows only ONE pending review per user per PR (PR-scoped,
 * not head-scoped), so ANY create 422s while one exists on whatever head
 * (GATE-REVIEW-SUBMIT-MODES): a `--gate review --submit` re-run must resolve it first (submit
 * via `submitPendingReview`, or delete it) rather than POST a second one. A
 * pending review is author-only, so its marker is never `visible` — this
 * reads the raw reviews list instead.
 *
 * No author-identity check is needed (GitHub lists a PENDING review only to
 * its own author), but "the caller's own" is not the same as "this tool's
 * own": the token may have a MANUAL pending draft from the GitHub UI.
 * Submitting or deleting that would be data loss, so this fails closed to a
 * dev-loops draft — only a pending review whose body carries the
 * `### Gate review: \`review\`` header (REVIEW_GATE_PENDING_HEADER_RE) is
 * treated as resolvable; a foreign/manual draft is left untouched and makes
 * this throw `own_pending_review_blocks_post` with the review id and a
 * `recovery`. The returned `sameHead` flag reports whether the pending
 * review's `commit_id` matches this round's head, so the caller can submit a
 * same-head pending as-is but clear a stale one before creating fresh (a
 * stale pending left in place would 422 the create). Returns
 * `{ id, commitId, body, commentUrl, sameHead }`, or `null` when no pending
 * review with an integer id exists.
 */
// Anchored to the START of the body (no `m` flag): a foreign draft that
// merely quotes the header line lower down must never match (GATE-REVIEW-SUBMIT-MODES).
// GATE_REVIEW_COMMENT_HEADER_RE (core) is scoped to draft_gate/
// pre_approval_gate only, so `review`'s own header is matched locally here.
const REVIEW_GATE_PENDING_HEADER_RE = /^###[ \t]+Gate review:[ \t]*`review`[ \t]*(?:\r?\n|$)/;

// The human-style wrapper of ADR 0335: the opener, then the mechanical review body in a collapsed block.
export const REVIEW_DETAILS_OPEN = "<details>\n<summary>dev-loops review details</summary>\n\n";
export const REVIEW_DETAILS_CLOSE = "\n\n</details>";
// The mechanical body inside the wrapper; a body without the wrapper is returned as it is. The opener cannot hold `<details>` (ADR 3905), so the first wrapper and the last close are the wrapper's own.
export function unwrapReviewDetails(body) {
  // Only a body that ends with the close marker is wrapped, so a manual draft that quotes a wrapped review and adds text after it stays foreign (GATE-REVIEW-SUBMIT-MODES).
  const trimmed = body.trimEnd();
  if (!trimmed.endsWith(REVIEW_DETAILS_CLOSE)) return body;
  const start = body.indexOf(REVIEW_DETAILS_OPEN);
  const end = trimmed.length - REVIEW_DETAILS_CLOSE.length;
  return start >= 0 && end >= start + REVIEW_DETAILS_OPEN.length ? body.slice(start + REVIEW_DETAILS_OPEN.length, end) : body;
}

// The hidden line that opens the human part of a human-mode review body. The opener refusal rejects `<!`, so it marks where the opener ends.
export const HUMAN_REVIEW_BOUNDARY = "<!-- dev-loops:human-review -->";

const GATE_TERMS_RE = /\b(?:judge|act|defer|reject|cluster|round|floor|unjudged|ledger|gate)\b/iu;
const RULE_ID_TOKEN_RE = /[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+/g;
let knownRuleIds;

/**
 * Fail-closed vocabulary guard of the human-mode review text (inline comment, body, body with opener).
 * It scans the visible part only: the text before the collapsed block, without HTML comments, fenced blocks, code spans and link destinations.
 * It refuses a gate term, a configured angle name in a label form (in parentheses or before a colon) or a registered rule id.
 * `source` picks the recovery: "opener" names the opener file, "draft" discards the kept pending draft first, anything else (finding or judge text) amends the ledger text.
 */
export function assertHumanReviewVocabulary(text, { angleNames = [], source = "finding", where = "" } = {}) {
  // Fenced blocks follow CommonMark: the close is a run of the same character at least as long as the opener, and a backtick opener has no backtick in its info string. An unclosed fence stays visible.
  const lines = String(text).split(REVIEW_DETAILS_OPEN)[0].replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const visible = [];
  for (let i = 0; i < lines.length; i++) {
    const opener = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[i]);
    if (opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
      const close = new RegExp(`^ {0,3}${opener[1][0]}{${opener[1].length},}[ \\t]*$`);
      const end = lines.findIndex((l, k) => k > i && close.test(l));
      if (end > i) {
        i = end;
        continue;
      }
    }
    visible.push(lines[i]);
  }
  const prose = visible.join("\n")
    .replace(BALANCED_CODE_SPAN_RE, "")
    .replace(/(\[[^\]\n]*\])\([^)\s]*\)/g, "$1");
  const labelRe = (name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\(\\s*${escaped}\\s*\\)|(?<![\\w-])${escaped}:`, "iu");
  };
  const fromMatch = (kind, m) => m && [kind, m[0], m.index];
  const ruleToken = (prose.match(RULE_ID_TOKEN_RE) ?? []).find((token) => (knownRuleIds ??= loadKnownRuleIds()).has(token));
  const hit = [
    fromMatch("gate term", GATE_TERMS_RE.exec(prose)),
    ...angleNames.map((name) => fromMatch("angle label", labelRe(name).exec(prose))),
    ruleToken && ["rule id", ruleToken, prose.indexOf(ruleToken)],
  ].find(Boolean);
  if (!hit) return;
  const [kind, found, index] = hit;
  const recovery = source === "opener"
    ? "edit the opener file to reword or remove the term"
    : source === "draft"
      ? "run --submit discard --interactive-confirm to drop the pending draft (then the same call with --confirmed-preview and the returned preview sha256), rerun --submit pending and then rerun the opener"
      : "change the finding text with scripts/github/write-gate-findings-log.mjs --gate review --amend-text <file> (see --help; when no preview exists, a call with an unknown fingerprint lists every finding with its fingerprint and writes nothing) and rerun --submit pending";
  const lineEnd = prose.indexOf("\n", index);
  const line = prose.slice(prose.lastIndexOf("\n", index - 1) + 1, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 100);
  throw Object.assign(new Error(`human review text refused: it holds the ${kind} "${found}" in "${line}"${where ? ` (${where})` : ""}. Recovery: ${recovery}.`), { recovery });
}

export async function findOwnPendingReview({ repo, pr, headSha }, { env, ghCommand, runChild = defaultRunChild }) {
  const payload = await ghJson(prReviewsApiArgs(repo, pr), { env, ghCommand, runChild });
  // A draft that carries a pending opener (ADR 3905) starts with the opener, so the header is read inside the wrapper.
  // CRLF becomes LF once, so the wrapper close and the header match and the returned body are LF text.
  const bodyOf = (r) => (typeof r?.body === "string" ? r.body.replace(/\r\n/g, "\n") : "");
  const pending = flattenPaginatedSlurp(payload).filter((r) => r?.state === "PENDING" && Number.isInteger(r?.id));
  const match = pending.find((r) => REVIEW_GATE_PENDING_HEADER_RE.test(unwrapReviewDetails(bodyOf(r))));
  if (!match) {
    if (pending.length === 0) return null;
    // GitHub allows one pending review per user, so a create would 422. The tool never submits, rewrites or deletes a draft it does not recognize (GATE-REVIEW-SUBMIT-MODES).
    const recovery = `operator: submit or delete pending review ${pending[0].id} on the pull request, then rerun --submit pending`;
    throw Object.assign(
      new Error(`Cannot post the review verdict for ${repo}#${pr}: your own pending review ${pending[0].id} blocks it (own_pending_review_blocks_post). Its body does not carry the review gate header. Recovery: ${recovery}.`),
      { reason: "own_pending_review_blocks_post", reviewId: pending[0].id, recovery },
    );
  }
  const commitId = typeof match.commit_id === "string" ? match.commit_id : null;
  return {
    id: match.id,
    commitId,
    body: bodyOf(match),
    commentUrl: typeof match.html_url === "string" && match.html_url.trim().length > 0 ? match.html_url.trim() : null,
    sameHead: commitId !== null && commitId === headSha,
  };
}

/**
 * Find the caller's own PENDING review of any body. GitHub lists a PENDING review only to its
 * author, so a PENDING entry in the reviews list is the caller's. `isToolDraft` marks a review
 * that `buildDraftReviewBody` wrote (the UI review's head-pinned draft). Returns `null` when none.
 */
export async function findOwnPendingDraft({ repo, pr }, gh) {
  const match = flattenPaginatedSlurp(await ghJson(prReviewsApiArgs(repo, pr), gh))
    .find((r) => r?.state === "PENDING" && Number.isInteger(r?.id));
  if (!match) return null;
  return { id: match.id, isToolDraft: typeof match.body === "string" && match.body.startsWith(DRAFT_VERDICT_PREFIX) };
}

/**
 * Find the caller's OWN same-head SUBMITTED review-gate review — the round's
 * existing surface for a `--gate review` rerun. Sibling of findOwnPendingReview
 * for the submitted (no longer PENDING) case: once submitted a review is no
 * longer PENDING, so findOwnPendingReview stops seeing it and a naive rerun
 * would POST a duplicate. Matches only a review whose `state` is not PENDING,
 * whose `commit_id` equals this round's head, and whose body opens with the
 * `### Gate review: \`review\`` header (REVIEW_GATE_PENDING_HEADER_RE).
 *
 * Author identity is REQUIRED here (unlike findOwnPendingReview): GitHub lists
 * EVERY submitted review, not only the caller's own, so a foreign author's
 * same-head review-gate review must never be treated as this tool's surface.
 * The `api user` login read is deferred until a header/head candidate exists,
 * so the common create path (no prior review) pays only the reviews list read.
 * Returns `{ id, body, commentUrl }` or `null`.
 */
export async function findOwnSubmittedReview({ repo, pr, headSha }, gh) {
  const payload = await ghJson(prReviewsApiArgs(repo, pr), gh);
  const candidates = flattenPaginatedSlurp(payload).filter((r) =>
    r?.state !== "PENDING"
    && Number.isInteger(r?.id)
    && typeof r?.commit_id === "string"
    && r.commit_id === headSha
    && REVIEW_GATE_PENDING_HEADER_RE.test(typeof r?.body === "string" ? r.body : ""),
  );
  if (candidates.length === 0) return null;
  const login = await resolveAuthenticatedLogin(gh);
  const own = candidates.find((r) =>
    typeof r?.user?.login === "string" && r.user.login.length > 0 && r.user.login === login,
  );
  if (!own) return null;
  return {
    id: own.id,
    body: typeof own.body === "string" ? own.body : "",
    commentUrl: typeof own.html_url === "string" && own.html_url.trim().length > 0 ? own.html_url.trim() : null,
  };
}

/**
 * Submit an existing PENDING review via
 * `POST /repos/<owner>/<repo>/pulls/<pr>/reviews/<id>/events`, mapping the
 * review-gate submit mode's event (`COMMENT` | `REQUEST_CHANGES` | `APPROVE`).
 * This preserves the pending review's already-attached inline comments — the
 * events endpoint submits the draft as-is; only the event (and an optional body
 * override) are sent. Distinct from `createGateReview`, which would 422 when a
 * pending review already exists (GATE-REVIEW-SUBMIT-MODES).
 */
export async function submitPendingReview({ repo, pr, reviewId, event, body }, { env, ghCommand, runChild = defaultRunChild }) {
  const payload = { event, ...(typeof body === "string" && body.length > 0 ? { body } : {}) };
  const result = await runChild(
    ghCommand,
    ["api", "-X", "POST", `repos/${repo}/pulls/${pr}/reviews/${reviewId}/events`, "--input", "-"],
    env,
    `${JSON.stringify(payload)}\n`,
  );
  assertGhSuccess(result, `gh api POST repos/${repo}/pulls/${pr}/reviews/${reviewId}/events`);
  return parseReviewMutationResponse(parseJsonText(result.stdout, { label: "gh api pulls reviews events (POST)" }));
}

/**
 * Delete an existing PENDING review via
 * `DELETE /repos/<owner>/<repo>/pulls/<pr>/reviews/<id>` — the "Discard" submit
 * choice (GATE-REVIEW-SUBMIT-MODES), distinct from "Leave pending" which leaves the draft in
 * place. Only ever called on the caller's OWN pending review (resolved via
 * `findOwnPendingReview`).
 */
export async function discardPendingReview({ repo, pr, reviewId }, { env, ghCommand, runChild = defaultRunChild }) {
  const result = await runChild(
    ghCommand,
    ["api", "-X", "DELETE", `repos/${repo}/pulls/${pr}/reviews/${reviewId}`],
    env,
  );
  assertGhSuccess(result, `gh api DELETE repos/${repo}/pulls/${pr}/reviews/${reviewId}`);
  return { reviewId };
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

function extractReviewedHeadSha(body) {
  const match = typeof body === "string" ? body.match(REVIEWED_HEAD_SHA_RE) : null;
  return match ? match[1].toLowerCase() : null;
}

export function collectVerdictHeadShas(comments, gate, headShas) {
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
export function crossCheckRoundFromReviewBodies(bodies, gate) {
  let max = 0;
  for (const body of bodies) {
    if (typeof body !== "string") continue;
    const header = body.match(REVIEW_HEADER_RE);
    if (!header || header[1] !== gate) continue;
    max = Math.max(max, Number(header[3]));
  }
  return max;
}

// Shared by the round cross-check (countLocalFindingsLogFiles) and the
// reject-close judge-disposition lookup (findJudgeDispositionForFingerprint,
// below) — both need the same repo/pr/gate local findings-log directory and
// filename set, and must never resolve a different one for the same inputs.
export async function listLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot }) {
  const samplePath = buildLogPath({ repo, pr, gate, headSha, tmpRoot });
  const dir = path.resolve(repoRoot, path.dirname(samplePath));
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err) {
    // An absent directory (ENOENT — the fresh-worktree/no-prior-round case)
    // is a genuine cache miss: treat it as an empty history. Any OTHER
    // readdir failure (EACCES, EIO, ENOTDIR, ...) means the directory's real
    // contents are simply unknown, not empty — rethrow so callers that must
    // fail closed on this (findJudgeDispositionForFingerprint, below) can
    // tell the two cases apart, rather than silently surfacing "no local
    // history" for a directory that may well hold a disagreeing verdict.
    if (err?.code === "ENOENT") return { dir, filenames: [] };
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
export function isFindingsLogName(gate, name) {
  return name.startsWith(`${gate}-`) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\.round-\d+)?\.json$/i.test(name.slice(gate.length + 1));
}

async function countLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot }) {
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
async function collectLocalJudgeDispositionMatches({ dir, filenames, repo, pr, gate, fp, angle }) {
  const matches = [];
  for (const filename of filenames) {
    if (angle !== undefined && !isFindingsLogName(gate, filename)) continue;
    let parsed;
    try {
      const file = path.join(dir, filename);
      parsed = angle === undefined ? JSON.parse(await readFile(file, "utf8")) : await readGateFindingsLedger(file);
    } catch (error) {
      if (angle !== undefined) throw error;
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
    const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
    for (const finding of findings) {
      if (!finding || typeof finding !== "object") continue;
      if (angle !== undefined && finding.angle !== angle) continue;
      if (typeof finding.judgeDisposition !== "string" || finding.judgeDisposition.trim().length === 0) continue;
      let fpMatches;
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
const verdictHeadOf = (candidates) => {
  const heads = new Set(candidates.map((m) => m.verdictHeadSha));
  const digests = new Set(candidates.map((m) => m.bodySha256));
  return {
    ...(candidates[0].finding ? { findings: candidates.map((m) => m.finding) } : {}),
    ...(heads.size === 1 && [...heads][0] ? { headSha: [...heads][0] } : {}),
    ...(digests.size === 1 && [...digests][0] ? { bodySha256: [...digests][0] } : {}),
  };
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
export async function findJudgeDispositionForFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp, angle }) {
  let matches;
  try {
    const { dir, filenames } = await listLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot });
    matches = await collectLocalJudgeDispositionMatches({ dir, filenames, repo, pr, gate, fp, angle });
  } catch {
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
  const same = (a, b) => a.disposition === b.disposition && (a.remedyKind ?? null) === (b.remedyKind ?? null);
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
export async function isStaleJudgeActFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp }) {
  const prior = await findJudgeDispositionForFingerprint({ repo, pr, gate, headSha, tmpRoot, repoRoot, fp });
  if (!(prior && !prior.ambiguous && prior.disposition === "act" && !prior.remedyKind && prior.headSha && prior.headSha.toLowerCase() !== headSha.toLowerCase())) return false;
  // --first-parent keeps the count on the PR's own line: the commits a base merge brings in sit behind the second parent.
  const range = `${prior.headSha}..${headSha}`;
  const counted = await runGitCommand(["rev-list", "--count", "--no-merges", "--first-parent", "--end-of-options", range], { repoRoot, timeout: 30_000 })
    .catch((error) => ({ code: 1, stderr: error.message }));
  if (counted.code !== 0) {
    throw new Error(`cannot read the range ${range} (${counted.stderr.trim() || `exit ${counted.code}`}). Run \`git fetch origin ${prior.headSha} ${headSha}\`, then run the same close again.`);
  }
  return Number(counted.stdout.trim()) > 0;
}

export async function priorPreApprovalCodeAct({ headSha, fp, angle, severity, malformed, review, round, ...lookup }) {
  if (!angle || severity === "question" || malformed) return null;
  const headers = review?.body?.match(new RegExp(REVIEW_HEADER_RE.source, "gm"));
  if (!review?.id || headers?.length !== 1 || ![headers[0], `### Gate review: \`pre_approval_gate\`\n${headers[0]}`]
    .some((prefix) => review.body.startsWith(prefix))) return null;
  const prior = await findJudgeDispositionForFingerprint({ ...lookup, gate: "pre_approval_gate", headSha, fp, angle });
  const priorHead = normalizeFullHeadSha(prior?.headSha);
  return prior?.disposition === "act" && !prior.remedyKind && priorHead && priorHead !== headSha
    && headers[0] === buildReviewHeaderMarker({ gate: "pre_approval_gate", headSha: priorHead, round })
    ? { headSha: priorHead, findings: prior.findings } : null;
}

// Tier 3 (last-resort) of the reject-close judge-disposition lookup: parses
// the ` — judge: <disposition>` suffix renderFindingLine stamps onto a
// finding's OWN posted comment at render time. That suffix is a snapshot of
// whatever the ledger recorded when the comment was FIRST posted, and the
// comment body is never edited afterward (only replies are added), so it
// survives every later round and a fresh worktree/clone with no local ledger
// history — at the cost of the rationale text, which is never rendered here,
// only the disposition token.
//
// The suffix shape is matched EXACTLY as renderFindingLine emits it — a
// single space, then a literal EM DASH, then a single space, "judge:", a
// single space, the disposition token, then end-of-line (a suffix with
// renderJudgeDetail's ` (follow-up N)` or ` - <reason>` never matches). renderFindingLine also neutralizes `judge:` in the
// reviewer summary, so the last ` — judge: <word>` on a line is always the
// genuine suffix. A looser `\s*` on either side would also
// match an unrelated (e.g. LLM-authored) summary that merely CONTAINS the
// same words with different spacing — this is a best-effort narrowing, not a
// full fix: a summary whose text happens to end with this BYTE-IDENTICAL
// shape (single spaces, no trailing content) is still indistinguishable from
// the genuine suffix by string shape alone; closing that gap fully would
// need a render-time change (e.g. a distinguishing token) in
// renderFindingLine itself, out of scope here.
const RENDERED_JUDGE_DISPOSITION_RE = /^\*\*[a-z][a-z0-9_-]*\*\*\s+\(`[^`\n]+`\):.* — judge: ([a-z][a-z0-9_-]*)$/mu;
// A detail-bearing legacy line (` (follow-up N)` or ` - <reason>`) is never disposition evidence: an already-posted, unjudged summary can end in the same bytes. The inline header is unambiguous (its angles neutralize the separator), so it keeps the detail tail.
// Header of the fixed inline layout (legacy bodies keep the suffix form above): `**<severity>** · <angles> · judge: <disposition>[ (follow-up N)][ - <reason>][ <evidence-only label>]`.
// The optional label is the exact text of renderEvidenceOnlyLabel and always ends the line.
// The severity token is lowercase, so a `**Problem:**` line never matches.
const RENDERED_HEADER_JUDGE_DISPOSITION_RE = /^\*\*[a-z][a-z0-9_-]*\*\* · [^\n]* · judge: ([a-z][a-z0-9_-]*)(?: \(follow-up \d+\))?(?: - [^\n]*)?(?: \(evidence only, no file change; its criterion stays unproven until the evidence lands\))?$/mu;

export function parseRenderedJudgeDisposition(body) {
  const match = typeof body === "string"
    ? (body.match(RENDERED_HEADER_JUDGE_DISPOSITION_RE) ?? body.match(RENDERED_JUDGE_DISPOSITION_RE))
    : null;
  return match ? match[1].toLowerCase() : null;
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
export async function resolveGateRound({ repo, pr, gate, headSha, reviews, issueComments, tmpRoot, repoRoot = process.cwd() }) {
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

// list-review-threads.mjs's fetchAllReviewThreads excerpts each thread's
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
function buildFullBodyByCommentId(comments) {
  const map = new Map();
  for (const comment of comments) {
    if (typeof comment?.databaseId === "string" && comment.databaseId.length > 0
      && typeof comment.body === "string" && comment.body.length > 0) {
      map.set(comment.databaseId, comment.body);
    }
  }
  return map;
}

function isTruncatedListingExcerpt(body) {
  return typeof body === "string" && body.length > BODY_EXCERPT_MAX_CHARS && body.endsWith(BODY_EXCERPT_ELLIPSIS);
}

export async function fetchThreadsWithFullBodies({ repo, pr }, gh) {
  const threads = await fetchAllReviewThreads({ repo, pr }, gh);
  const snapshot = await captureParsedReviewThreads({ repo, pr }, gh);
  const fullBodyByCommentId = buildFullBodyByCommentId(snapshot.comments);
  const threadsWithFullBodies = threads.map((thread) => {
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

/**
 * Fold every OWN-AUTHORED review body and review thread's finding fingerprints
 * into a suppression set. A foreign review or thread quoting (or forging) a
 * marker that happens to fingerprint-match a real finding must never silently
 * suppress it from being re-raised.
 */
export function collectSuppressedFingerprints({ reviews, threads, login }) {
  const suppressed = new Set();
  for (const review of reviews ?? []) {
    if (review.author === login) collectFingerprints(review.body, suppressed);
  }
  for (const thread of threads ?? []) {
    // A pending draft is deleted before the new review lands, so its markers must not suppress.
    if (thread.author === login && thread.pendingDraft !== true) collectFingerprints(thread.body, suppressed);
  }
  return suppressed;
}
