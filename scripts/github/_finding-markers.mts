/**
 * The markers of a finding, of a deferral and of a review header, with one parser for each, and the
 * trust test for the evidence of a marker.
 */
import { isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { sanitizeCopilotSummonTokens } from "@dev-loops/core/github/copilot-helpers";
import { JUDGE_DISPOSITIONS, normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import { LIFECYCLE_GATES } from "@dev-loops/core/loop/gates";
import { escapeProse, sanitizeCodeSpan, sanitizeInline } from "./_gate-finding-text.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";

/** A raw REST comment or review, as far as the trust test reads it. */
type RestItem = { user?: { login?: string | null } | null; author_association?: string | null };
type ThreadRead = { author?: string | null; body?: unknown; pendingDraft?: boolean };
type CommentNode = { author?: { login?: string | null } | null; body?: string; createdAt?: string };

// ---------------------------------------------------------------------------
// Finding marker
// ---------------------------------------------------------------------------

// Anchored to the START of a line (multiline `m`): a marker quoted mid-line
// inside a finding's own free text (e.g. a recommendation that pastes a prior
// marker as an example) must never be honored as a real marker. Every marker
// this module renders is always the first character of its own line, so this
// anchor costs nothing against genuine markers.
// The judge disposition is a second comment on the same line, so a reader of the earlier form still parses the marker. It sits in a
// lookahead: a match ends with the marker's own `-->`, which the deferral stamp rewrites.
export const FINDING_MARKER_RE = /^<!--\s*dev-loops:finding\s+([0-9a-f]{16})\s+severity=([a-z0-9._-]+)\s+angle=([a-z0-9._-]+)\s+round=(\d+)(?:\s+ov=(1))?(?:\s+disposition=(deferred))?(?:\s+issue=(\d+))?\s*-->(?=(?:<!-- dev-loops:judge ([a-z]+) -->)?)/m;
const FINDING_MARKER_FP_ONLY_RE = /^<!--\s*dev-loops:finding\s+([0-9a-f]{16})\b/gm;

export function parseFindingMarker(text: unknown) {
  const match = typeof text === "string" ? text.match(FINDING_MARKER_RE) : null;
  if (!match) return null;
  return {
    fp: match[1]!,
    severity: normalizeSeverity(match[2]) as string,
    angle: match[3]!,
    round: Number(match[4]),
    operatorVisible: match[5] === "1",
    disposition: match[6] ?? null,
    issue: match[7] ? Number(match[7]) : null,
    // Absent on a comment of an earlier version; its reader then takes the disposition from the rendered text.
    ...(JUDGE_DISPOSITIONS.includes(match[8]!) ? { judge: match[8]! } : {}),
  };
}

// Readable: a round of at least 1, and a judge comment behind the marker, if one is there, holds one known word.
export function readableFindingMarkers(text: string) {
  return [...text.matchAll(new RegExp(FINDING_MARKER_RE.source, "gm"))].filter((match) => {
    const round = Number(match[4]);
    if (!Number.isSafeInteger(round) || round < 1) return false;
    return JUDGE_DISPOSITIONS.includes(match[8]!) || !/^<!--\s*dev-loops:judge\b/.test(text.slice(match.index + match[0].length));
  });
}

/** The finding markers of a text that cannot be read, with the fingerprint each still shows. */
export function unreadableFindingMarkers(text: unknown) {
  if (typeof text !== "string") return [];
  const readable = new Set(readableFindingMarkers(text).map((match) => match.index));
  const unreadable: Array<{ fp: string | null; angle: string | null; malformed: true }> = [];
  for (const match of text.matchAll(/^<!--\s*dev-loops:finding\b(?:[ \t]+([0-9a-f]{1,16})\b)?/gm)) {
    if (readable.has(match.index)) continue;
    const angle = /^\s+severity=[a-z0-9._-]+\s+angle=([a-z0-9._-]+)\b/.exec(text.slice(match.index + match[0].length))?.[1] ?? null;
    unreadable.push({ fp: match[1] ?? null, angle, malformed: true });
  }
  return unreadable;
}

// A gate thread whose marker cannot be read is not external: the thread judge must not close it.
// Only a body that starts with the marker is a gate comment; a partial marker quoted further down is external text.
export const startsUnreadable = (body: string) => /^\s*<!--\s*dev-loops:finding\b/.test(body) && unreadableFindingMarkers(body).length > 0;

export function collectFingerprints(text: unknown, set: { add(fp: string): unknown }) {
  if (typeof text !== "string") return;
  for (const match of text.matchAll(FINDING_MARKER_FP_ONLY_RE)) {
    set.add(match[1]!);
  }
}

export function fixedActThreadMembers(body: string, marker: { fp: string; angle: string; severity: string }) {
  const members = new Map<string, { fp: string; angle: string; severity: string; malformed?: undefined }>([[`${marker.fp}:${marker.angle}`, { fp: marker.fp, angle: marker.angle, severity: marker.severity }]]);
  for (const [, fp, severity, angle] of readableFindingMarkers(body)) {
    const key = `${fp}:${angle}`;
    if (!members.has(key)) members.set(key, { fp: fp!, angle: angle!, severity: normalizeSeverity(severity) as string });
  }
  return [...members.values(), ...unreadableFindingMarkers(body)];
}

/** A gate thread is deferred only when its body carries a finding marker and every marker fingerprint on it is in deferredFps. */
export function isDeferredGateThread(body: string, deferredFps: { has(fp: unknown): boolean }) {
  const marker = parseFindingMarker(body);
  if (!marker || unreadableFindingMarkers(body).length > 0) return false;
  const fps = new Set([marker.fp]);
  collectFingerprints(body, fps);
  return [...fps].every((fp) => deferredFps.has(fp));
}

/** First line of a `rejected` reply; the only reply that declines a finding. */
export const DECLINE_MARKER = "<!-- dev-loops:declined -->";

/**
 * The resolved gate-authored threads of a raw review-threads payload, kept slim for the decline-closed set:
 * { fps, repliedAt } per thread whose root comment author is the authenticated gate login and whose root carries a finding marker.
 * `repliedAt` holds the creation time (ms) of each later comment authored by that login that starts with DECLINE_MARKER; any other reply
 * closes nothing. A missing login yields none (GATE-REVIEW-COMMENT-TRUST).
 */
export function resolvedGateThreadsOf(threadsPayload: unknown, login: string | null | undefined) {
  if (!login || !Array.isArray(threadsPayload)) return [];
  return threadsPayload.flatMap((node: { isResolved?: boolean; comments?: { nodes?: CommentNode[] } } | null) => {
    const [root, ...replies] = node?.comments?.nodes ?? [];
    if (!node?.isResolved || root?.author?.login !== login) return [];
    const marker = parseFindingMarker(root!.body);
    if (!marker) return [];
    const fps = new Set([marker.fp]);
    collectFingerprints(root!.body, fps);
    const unreadable = unreadableFindingMarkers(root!.body).map((m) => m.fp);
    return [{ fps: [...fps], ...(unreadable.length > 0 ? { unreadable } : {}), repliedAt: replies.filter((r) => r?.author?.login === login && r.body?.startsWith(DECLINE_MARKER)).map((r) => Date.parse(r?.createdAt!)).filter(Number.isFinite) }];
  });
}

/**
 * Fold every OWN-AUTHORED review body and review thread's finding fingerprints
 * into a suppression set. A foreign review or thread quoting (or forging) a
 * marker that happens to fingerprint-match a real finding must never silently
 * suppress it from being re-raised.
 */
export function collectSuppressedFingerprints({ reviews, threads, login }: { reviews?: ThreadRead[] | null; threads?: ThreadRead[] | null; login?: string | null }) {
  const suppressed = new Set<string>();
  for (const review of reviews ?? []) {
    if (review.author === login) collectFingerprints(review.body, suppressed);
  }
  for (const thread of threads ?? []) {
    // A pending draft is deleted before the new review lands, so its markers must not suppress.
    if (thread.author === login && thread.pendingDraft !== true) collectFingerprints(thread.body, suppressed);
  }
  return suppressed;
}

// ---------------------------------------------------------------------------
// Review header marker
// ---------------------------------------------------------------------------

/**
 * The header markers of a review body that name one of `gates`. Only a marker at a line start counts: the review header
 * (buildReviewHeaderMarker) is always on its own line, never quoted mid-line.
 */
export function reviewHeaderMarkers(body: unknown, gates: readonly string[] = LIFECYCLE_GATES) {
  if (typeof body !== "string") return [];
  return [...body.matchAll(/^<!--\s*dev-loops:gate-findings-review\s+(draft_gate|pre_approval_gate|review)\s+([0-9a-f]{7,64})\s+round=(\d+)\s*-->/gm)]
    .filter((match) => gates.includes(match[1]!))
    .map((match) => ({ text: match[0], gate: match[1]!, headSha: match[2]!, round: Number(match[3]), end: match.index + match[0].length }));
}

export const parseReviewHeaderMarker = (body: unknown, gates?: readonly string[]) => reviewHeaderMarkers(body, gates)[0] ?? null;

// Scoped to gate "review" ONLY — deliberately narrower than the default gates of
// parseReviewHeaderMarker (draft_gate/pre_approval_gate), so a reader of it can never be
// mistaken for, or mistakenly widen, those gates' own round bookkeeping.
export const REVIEW_ONLY: readonly string[] = ["review"];

const REVIEW_LEDGER_LINE_RE = /^\r?\n<!-- dev-loops:review-ledger ([0-9T:.+\-Z]+) -->(?:\r?\n|$)/;

// The ledger line counts only directly after the header marker, so quoted finding text cannot forge it.
export function readReviewLedgerLine(body: string): { marker: string | undefined; ledger: string | undefined } {
  const header = parseReviewHeaderMarker(body, REVIEW_ONLY);
  return { marker: header?.headSha, ledger: header ? REVIEW_LEDGER_LINE_RE.exec(body.slice(header.end))?.[1] : undefined };
}

// ---------------------------------------------------------------------------
// Deferral marker
// ---------------------------------------------------------------------------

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

export type DeferredEntry = { fingerprint: string; severity: string; angle: string; summary?: string; refUrl?: string };

function formatDeferredFindingEntry({ fingerprint, severity, angle, summary, refUrl }: DeferredEntry) {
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
const deferralSourceLine = (repo: string, pr: number) => `Gate findings deferred from https://github.com/${repo}/pull/${pr} (recorded as a comment; no issue is created for a deferred finding):`;

export function buildDeferredFindingsComment({ repo, pr, entries }: { repo: string; pr: number; entries: DeferredEntry[] }) {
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
export const isDeferralCommentFromPr = (body: unknown, { repo, pr }: { repo: string; pr: number }) => typeof body === "string"
  && body.startsWith(DEFERRED_SUMMARY_MARKER)
  && body.split(/\r?\n/)[1]?.toLowerCase() === deferralSourceLine(repo, pr).toLowerCase();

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

// ---------------------------------------------------------------------------
// Trust test for the evidence of a marker
// ---------------------------------------------------------------------------

/**
 * Keep only the reviews/comments that may feed resolveGateRound (ADR 0248): a
 * trusted-association author (Copilot allowed) or the already-resolved viewer
 * login. Callers hold that login, so this adds no gh call.
 */
export function filterTrustedRoundInputs<T extends RestItem>(items: T[] | null | undefined, viewerLogin: string | null | undefined) {
  return (items ?? []).filter((c) => isTrustedRestComment(c, { allowCopilot: true }) || (Boolean(viewerLogin) && c?.user?.login === viewerLogin));
}

/**
 * The one trust predicate for raw REST comments/reviews that feed gate evidence
 * (ADR 0248): trusted by association (maintainer or Copilot) or authored by the
 * authenticated viewer (the gate poster's own identity, which may be a bot).
 * The viewer lookup runs only when an untrusted candidate exists; a failed
 * lookup trusts by association only. With `runtime.requireViewer`, a failed
 * lookup throws a `viewer_lookup_failed` refusal instead, for a caller that
 * treats a missing verdict as permission to write. `runtime.onUnread` runs when
 * the lookup fails without it, because a verdict of the viewer can then be hidden.
 */
export async function resolveTrustedEvidencePredicate(candidates: RestItem[], runtime: Parameters<typeof resolveAuthenticatedLogin>[0] & { requireViewer?: boolean; onUnread?: () => void }) {
  const trustedByAssociation = (c: RestItem) => isTrustedRestComment(c, { allowCopilot: true });
  let viewerLogin: string | null = null;
  if (candidates.some((c) => !trustedByAssociation(c))) {
    try {
      viewerLogin = await resolveAuthenticatedLogin(runtime);
    } catch (cause) {
      if (runtime.requireViewer === true) {
        const error = Object.assign(
          new Error(`Viewer lookup failed (${(cause as Error).message}), so gate evidence posted by the viewer cannot be seen. Refusing to continue.`, { cause }),
          { code: "viewer_lookup_failed", recovery: "make `gh api user` return the login that posts gate verdicts (check it with `gh auth status`; an installation token such as GITHUB_TOKEN cannot read it), then rerun the command" },
        );
        throw error;
      }
      runtime.onUnread?.();
      viewerLogin = null;
    }
  }
  return (c: RestItem) => trustedByAssociation(c) || (viewerLogin !== null && c?.user?.login === viewerLogin);
}
