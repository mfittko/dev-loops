/**
 * Shared deterministic helpers for Copilot-related GitHub data.
 * Pure functions with no filesystem or network dependencies.
 */

import { BLOCKED_BY_VALUES, GATE_REVIEW_VERDICT_SET } from "../loop/policy-constants.mts";
import { trimmedOrNull } from "../loop/normalize.mts";
import { isSanctionedCopilotReviewerLogin } from "./comment-trust.mts";

// Same whitelist as the loop-state reader: two copies could drift, and a guard
// acting on the gate's behalf must agree with the gate about what a submitted
// review is.
export const SUBMITTED_REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);

// Copilot's `ccr-overview-v2` COMMENTED review opens with ONE of three
// disposition headers: "### 🟢 Approval recommended" (clean), "### 🟡 Changes
// recommended" (findings), or "### 🔵 Needs a closer look" (non-approval, the
// reviewer is uncertain). All Copilot reviews are COMMENTED, so this header is
// the only body signal. We match the disposition by its TEXT, not the emoji:
// the old 🟡-only key read the 🔵 "Needs a closer look" non-approval as clean
// and would fail-open on any future glyph change. Line-anchor the disposition
// header (`^###\s+`, multiline) with the emoji optional so a body merely
// QUOTING a phrase ("No changes recommended") never false-positives.
const COPILOT_DISPOSITION_HEADER_RE = /^###\s+(.+)$/mu;
// Strip a leading emoji/glyph run (any leading non-letters) so the text alone
// is compared, then lowercase for a case-insensitive disposition lookup.
const COPILOT_DISPOSITION_LEADING_GLYPHS_RE = /^[^\p{L}]+/u;
const COPILOT_CLEAN_DISPOSITION = "approval recommended";
const COPILOT_CHANGES_RECOMMENDED_DISPOSITION = "changes recommended";
const COPILOT_NEEDS_CLOSER_LOOK_DISPOSITION = "needs a closer look";

// Canonical current-head Copilot review body dispositions. `changes_recommended`
// (🟡) and `unrecognized` are actionable non-approvals; `needs_closer_look` (🔵)
// is a soft, conductor-overridable non-approval; `clean` (🟢) and `none` (no
// disposition header, except a zero-file review, which is `unrecognized`) are not findings. Both the loop-block signal
// (copilotReviewBodySignalsChanges) and the merge-convergence precondition read
// the SAME classification, so the two can never drift.
export const COPILOT_DISPOSITION = Object.freeze({
  CLEAN: "clean",
  CHANGES_RECOMMENDED: "changes_recommended",
  NEEDS_CLOSER_LOOK: "needs_closer_look",
  UNRECOGNIZED: "unrecognized",
  NONE: "none",
  // Copilot posted its error text instead of a review (ADR 0114). Not a
  // submitted Copilot review for convergence, round counts or current-head facts.
  REVIEW_ERROR: "review_error",
});

const COPILOT_REVIEW_ERROR_PREFIX_RE = /^copilot (?:encountered an error|was unable to review this pull request)/i;
const COPILOT_ZERO_FILE_REVIEW_RE = /wasn['’]t able to review any files|reviewed 0 out of \d+ changed files/i;

/**
 * Classify a Copilot review's current-head body disposition. Text-matched (not
 * emoji-keyed) so a glyph change never silently reclassifies. Fails closed: an
 * unrecognized `### ` disposition header returns UNRECOGNIZED (an actionable
 * non-approval), so a future format change degrades safe.
 */
export function classifyCopilotReviewBodyDisposition(state: unknown, body: unknown) {
  const normalizedState = typeof state === "string" ? state.toUpperCase() : "";
  // A human-style CHANGES_REQUESTED is always actionable regardless of body.
  if (normalizedState === "CHANGES_REQUESTED") return COPILOT_DISPOSITION.CHANGES_RECOMMENDED;
  if (normalizedState !== "COMMENTED") return COPILOT_DISPOSITION.NONE;
  if (typeof body !== "string") return COPILOT_DISPOSITION.NONE;

  const headerMatch = body.match(COPILOT_DISPOSITION_HEADER_RE);
  // No disposition header at all (empty body, generic footer, legacy format):
  // no body signal, so this is not a finding, except a zero-file review.
  // The header check runs first, so a header body never reads as an error review.
  if (!headerMatch) {
    if (COPILOT_REVIEW_ERROR_PREFIX_RE.test(body.trim())) return COPILOT_DISPOSITION.REVIEW_ERROR;
    // A zero-file review is not a clean review (ADR 0237).
    return COPILOT_ZERO_FILE_REVIEW_RE.test(body) ? COPILOT_DISPOSITION.UNRECOGNIZED : COPILOT_DISPOSITION.NONE;
  }

  const disposition = headerMatch[1]
    .replace(COPILOT_DISPOSITION_LEADING_GLYPHS_RE, "")
    .trim()
    .toLowerCase();
  if (disposition === COPILOT_CLEAN_DISPOSITION) return COPILOT_DISPOSITION.CLEAN;
  if (disposition === COPILOT_CHANGES_RECOMMENDED_DISPOSITION) return COPILOT_DISPOSITION.CHANGES_RECOMMENDED;
  if (disposition === COPILOT_NEEDS_CLOSER_LOOK_DISPOSITION) return COPILOT_DISPOSITION.NEEDS_CLOSER_LOOK;
  // Fail closed on an unrecognized disposition header on the current head.
  return COPILOT_DISPOSITION.UNRECOGNIZED;
}

// Whether a review (GraphQL or REST shape) is a Copilot error review. Callers
// filter by Copilot login first.
export function isCopilotErrorReview(review: any) {
  return classifyCopilotReviewBodyDisposition(review?.state, review?.body) === COPILOT_DISPOSITION.REVIEW_ERROR;
}

export function copilotReviewBodySignalsChanges(state: unknown, body: unknown) {
  const disposition = classifyCopilotReviewBodyDisposition(state, body);
  return disposition === COPILOT_DISPOSITION.CHANGES_RECOMMENDED
    || disposition === COPILOT_DISPOSITION.NEEDS_CLOSER_LOOK
    || disposition === COPILOT_DISPOSITION.UNRECOGNIZED;
}
const GATE_REVIEW_NAMES = new Set(["draft_gate", "pre_approval_gate"]);
// `review` is a RECOGNIZED gate header that carries no draft/pre-approval
// evidence by design. Recognizing it lets
// parseGateReviewCommentFields return null on a `review` header instead of
// treating it as an unidentified body.
const NON_EVIDENCE_GATE_NAMES = new Set(["review"]);
const RECOGNIZED_GATE_NAMES = new Set([...GATE_REVIEW_NAMES, ...NON_EVIDENCE_GATE_NAMES]);
const GATE_EXECUTION_MODES = new Set(["fanout_fanin", "inline_single_agent"]);
// Size-budget outcome vocabulary; mirrors check-size-budget.mjs's
// computeSizeBudget outcome enum exactly. This file only round-trips it.
const GATE_SIZE_OUTCOMES = new Set(["pass", "escalate", "block"]);

// The literal header line the gate review body emits first (producer:
// _verdict-body.mts's renderGateReviewCommentBody). Owned here so
// every consumer reads the same literal instead of restating it. Line-start
// anchored (`m`) so a quoted header in a reply/blockquote can't match.
export const GATE_REVIEW_COMMENT_HEADER_RE = /^###\s+Gate review:\s*`(draft_gate|pre_approval_gate)`\s*$/m;

/** Returns the matched gate name when `body` carries a genuine gate verdict header, else null. */
export function matchGateReviewCommentHeader(body: unknown) {
  if (typeof body !== "string") return null;
  const match = body.match(GATE_REVIEW_COMMENT_HEADER_RE);
  return match ? match[1] : null;
}

// Machine-authored gate artifacts that must never win the newest-gate-marker
// tie-break in the two summarizers below: a historical standalone findings
// review or deferred-summary comment embeds a gate name and a sha-shaped id
// that must not be mistaken for a verdict.
// Excluded here because this module is the merge point every consumer routes
// through.
//
// Line-anchored (`^` with `m`) so only a marker at column 0 is excluded; a
// genuine verdict whose findings merely QUOTE the marker mid-line still counts.
// The set covers exactly four tokens: the per-round review marker
// (gate-findings-review), post-gate-findings.mjs's findings-COMMENT marker
// (gate-findings), the deferred-summary comment and the untrusted-comments-skipped note. Without the
// findings-comment marker, that comment parses as a verdict candidate and the
// verdict upsert overwrites it in place, silently destroying the round's
// findings record. Every branch is delimiter-anchored (token followed by
// whitespace or `-->`) so no suffixed `<token>-<x>` variant matches.
const GATE_MACHINE_ARTIFACT_MARKER_RE = /^<!--\s*dev-loops:(?:gate-findings-review|gate-findings|deferred-summary|untrusted-comments-skipped)(?=\s|-->)/mu;

export function isGateMachineArtifactBody(body: unknown) {
  if (typeof body !== "string" || !GATE_MACHINE_ARTIFACT_MARKER_RE.test(body)) {
    return false;
  }
  // A gate round posts ONE PR review carrying BOTH the verdict header and the
  // gate-findings-review marker. Such a body IS the verdict, so the
  // producer-owned header wins over the artifact marker. Only a marker-bearing
  // body with NO verdict header stays excluded.
  return matchGateReviewCommentHeader(body) === null;
}

export function isCopilotLogin(login: unknown): boolean {
  return typeof login === "string" && /^copilot(?:[^a-z]|$)/i.test(login);
}

/**
 * Resolve whether Copilot is present as a reviewer on a PR from the REVIEW
 * surface only — requested reviewers plus submitted reviews — never from
 * assignees. Assignment is a disjoint surface: on a reviewer-configured
 * repo Copilot is never an assignee, so an assignee-based proxy would falsely
 * report a configured Copilot reviewer as absent and let the gate skip the
 * Copilot-convergence requirement on a false premise.
 */
export function resolveCopilotReviewPresence({ requested = false, reviews = [] }: {
  /** Copilot is listed in the PR's requested_reviewers. */
  requested?: boolean;
  /** PR review list. */
  reviews?: Array<{ author?: { login?: string } | null }>;
} = {}): { present: boolean; sources: string[] } {
  const list = Array.isArray(reviews) ? reviews : [];
  const sources = [];
  if (requested === true) {
    sources.push("requested_reviewer");
  }
  if (list.some((review) => isSanctionedCopilotReviewerLogin(review?.author?.login))) {
    sources.push("submitted_review");
  }
  return { present: sources.length > 0, sources };
}

// Anti-summon literal: bare-text `@copilot` or a `/copilot*` slash command.
// Both the write-side sanitizer and the read-side guard key off this shape so a
// gate-evidence comment can quote the rule (in a code span/fence) without arming
// the request-copilot-review.mjs anti-summon guard. The token regex carries the
// same left word-boundary as the guard regex so the sanitizer never mangles text
// the guard would not arm on (e.g. user@copilot.example).
const COPILOT_SUMMON_TOKEN_RE = /(?<=^|\W)(@copilot|\/copilot[a-z0-9_-]*)/gi;
const COPILOT_SUMMON_WORD_BOUNDARY_RE = /(?:^|\W)(@copilot|\/copilot)(?:$|\W)/i;
// GFM inline code span: an N-backtick run, lazy content, closed by a same-length
// run. Covers single-backtick spans as well as double-backtick spans wrapping a
// literal backtick.
const INLINE_CODE_SPAN_RE = /(`+)[\s\S]*?\1(?!`)/g;
const ZERO_WIDTH_JOINER = "\u200D";

// CommonMark: a closing fence repeats the opening char, is at least as long, and has nothing after it.
function closesFence(trimmed: string, opener: string) {
  return trimmed.startsWith(opener) && new RegExp(`^\\${opener[0]}+$`).test(trimmed);
}

// Apply `transformLine` to every markdown line OUTSIDE a fenced code block
// (```/~~~), leaving fence-delimiter lines and fenced content untouched.
function transformNonFencedLines(text: string, transformLine: (line: string) => string) {
  const lines = String(text).split(/\r?\n/);
  let inFencedBlock = false;
  let fencedDelimiter = "";
  const transformed = lines.map((line) => {
    const rawTrimmed = line.trim();
    const fenceMatch = rawTrimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFencedBlock) {
        inFencedBlock = true;
        fencedDelimiter = fenceMatch[1];
        return line;
      }
      if (closesFence(rawTrimmed, fencedDelimiter)) {
        inFencedBlock = false;
        fencedDelimiter = "";
        return line;
      }
    }
    if (inFencedBlock) {
      return line;
    }
    return transformLine(line);
  });
  return transformed.join("\n");
}

// Apply `replaceSegment` to every part of a line that lies OUTSIDE an inline
// code span (any N-backtick GFM span), leaving span content untouched.
function transformOutsideSpans(line: string, replaceSegment: (segment: string) => string) {
  let result = "";
  let last = 0;
  for (const span of line.matchAll(INLINE_CODE_SPAN_RE)) {
    result += replaceSegment(line.slice(last, span.index));
    result += span[0];
    last = span.index + span[0].length;
  }
  return result + replaceSegment(line.slice(last));
}

// Wrap bare `@copilot`/`/copilot*` tokens in backticks so a comment can quote the
// anti-summon rule without arming it. Tokens already inside an inline code span
// are left untouched.
function wrapBareSummonTokensInLine(line: string) {
  return transformOutsideSpans(line, (segment) => segment.replace(COPILOT_SUMMON_TOKEN_RE, "`$1`"));
}

// Does this single (non-fenced) line still arm the guard scan after inline code
// spans are dropped? Mirrors stripMarkdownCodeForScan's per-line step. Spans are
// replaced with a SPACE, not the empty string: the fragments flanking a span
// must never be rejoined into a token that was not present ("@copi`x`lot" is not
// a summon), while a token directly abutting a span ("text`x`@copilot", which
// GitHub renders as a real mention) still arms.
function lineArmsSummonGuard(line: string) {
  return COPILOT_SUMMON_WORD_BOUNDARY_RE.test(line.replace(INLINE_CODE_SPAN_RE, " "));
}

const ZWJ_FALLBACK_RE = /(?<=^|\W)([@/])(copilot)/gi;

// Sanitize one line, verifying against the guard scan. Backtick-wrapping is the
// primary neutralization (visible, greppable), but pre-existing backticks can
// destabilize it: an unbalanced stray backtick re-exposes the token to the
// guard's span-stripping, and adjacent spans can make the wrapped line
// re-tokenize on the next pass and grow by a backtick per rewrite. So the
// wrapped result is accepted only when it is BOTH guard-inert AND a fixed point
// of the wrapper; otherwise fall back to a zero-width joiner in the residual
// tokens outside the wrapped line's spans — invisible, guard-inert, and
// idempotent. Working on the wrapped line preserves stable wraps and keeps the
// joiner out of legitimate pre-existing code spans.
function sanitizeSummonLine(line: string) {
  const wrapped = wrapBareSummonTokensInLine(line);
  if (!lineArmsSummonGuard(wrapped) && wrapBareSummonTokensInLine(wrapped) === wrapped) {
    return wrapped;
  }
  return transformOutsideSpans(wrapped, (segment) => segment.replace(ZWJ_FALLBACK_RE, `$1${ZERO_WIDTH_JOINER}$2`));
}

export function sanitizeCopilotSummonTokens(text: unknown) {
  return transformNonFencedLines(String(text), sanitizeSummonLine);
}

// Drop all markdown code content (fenced blocks entirely, inline spans per
// line) from `text`, leaving only bare-text markdown to scan. Unlike
// transformNonFencedLines, fenced content here must be REMOVED, not kept:
// leaving it would let bare text inside a fence still match the summon scan.
export function stripMarkdownCodeForScan(text: unknown) {
  const lines = String(text).split(/\r?\n/);
  let inFencedBlock = false;
  let fencedDelimiter = "";
  const kept: string[] = [];
  for (const line of lines) {
    const rawTrimmed = line.trim();
    const fenceMatch = rawTrimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFencedBlock) {
        inFencedBlock = true;
        fencedDelimiter = fenceMatch[1];
      } else if (closesFence(rawTrimmed, fencedDelimiter)) {
        inFencedBlock = false;
        fencedDelimiter = "";
      }
      continue;
    }
    if (inFencedBlock) {
      continue;
    }
    // Space (not empty-string) replacement: see lineArmsSummonGuard.
    kept.push(line.replace(INLINE_CODE_SPAN_RE, " "));
  }
  return kept.join("\n");
}

// The request-copilot-review.mjs anti-summon guard scan: true when `text`
// contains a bare-text (not code-spanned/fenced) `@copilot` or `/copilot`
// occurrence. Quoting the rule inside backticks or a fenced block is exempt.
export function containsBareCopilotSummon(text: unknown) {
  return COPILOT_SUMMON_WORD_BOUNDARY_RE.test(stripMarkdownCodeForScan(text));
}

export function normalizeTimestamp(value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function extractReviewCommitSha(review: any) {
  const graphqlSha = typeof review?.commit?.oid === "string" ? review.commit.oid.trim() : "";
  const restSha = typeof review?.commit_id === "string" ? review.commit_id.trim() : "";
  const camelCaseSha = typeof review?.commitId === "string" ? review.commitId.trim() : "";
  const sha = graphqlSha || restSha || camelCaseSha;
  return sha.length > 0 ? sha : null;
}

function stripOptionalCodeTicks(value: unknown) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripGateCommentMarkdown(rawLine: string) {
  let line = rawLine.trim();
  if (line.length === 0) {
    return "";
  }
  line = line.replace(/^#{1,6}\s+/u, "");
  line = line.replace(/\*\*/gu, "");
  return line.trim();
}

// Recognizes BOTH evidence gates and the non-evidence `review` gate:
// parseGateReviewCommentFields relies on `review` coming back identified (not
// null) so it can return null for the non-evidence gate.
function normalizeGateReviewName(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).toLowerCase();
  return RECOGNIZED_GATE_NAMES.has(normalized) ? normalized : null;
}

function normalizeGateReviewVerdict(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).toLowerCase();
  return GATE_REVIEW_VERDICT_SET.has(normalized) ? normalized : null;
}

function normalizeGateReviewHeadSha(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).toLowerCase();
  return /^[0-9a-f]{7,64}$/i.test(normalized) ? normalized : null;
}

function normalizeGateExecutionMode(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).toLowerCase();
  return GATE_EXECUTION_MODES.has(normalized) ? normalized : null;
}

function normalizeGateSizeOutcome(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).toLowerCase();
  return GATE_SIZE_OUTCOMES.has(normalized) ? normalized : null;
}

function normalizeGateSizeTouchesT1(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).toLowerCase();
  if (normalized === "touched") return true;
  if (normalized === "not touched") return false;
  return null;
}

// "none" | "granted" | "granted by <name>" — only a verdict posted before the
// waiver line was removed carries it; a new verdict reads back null for both
// fields. The approver name is free text, so only trimming is applied here.
function normalizeGateSizeWaiver(value: unknown) {
  const normalized = stripOptionalCodeTicks(value).trim();
  if (/^none$/iu.test(normalized)) return { granted: false, approvedBy: null };
  const grantedMatch = normalized.match(/^granted(?:\s+by\s+(.+))?$/iu);
  if (grantedMatch) {
    const approvedBy = grantedMatch[1]?.trim();
    return { granted: true, approvedBy: approvedBy && approvedBy.length > 0 ? approvedBy : null };
  }
  return null;
}

// `**Converged:** fixer <sha> delta sha256:<digest>` (the body-only converged post): a present but
// unparseable line is `{ malformed: true }`, never silently absent.
function normalizeGateConverged(value: string): GateConverged {
  const m = /^fixer\s+`?([0-9a-f]{40}|[0-9a-f]{64})`?\s+delta\s+`?(sha256:[0-9a-f]{64})`?$/iu.exec(value.trim());
  return m ? { fixerCommit: m[1].toLowerCase(), deltaDigest: m[2].toLowerCase() } : { malformed: true };
}

type GateConverged = { fixerCommit?: string; deltaDigest?: string; malformed?: true };

interface GateCommentFields {
  gate: string | null;
  headSha: string | null;
  verdict: string | null;
  findingsSummary: string | null;
  nextAction: string | null;
  executionMode: string | null;
  inlineReason: string | null;
  sizeOutcome: string | null;
  sizeTouchesT1: boolean | null;
  sizeWaiverGranted: boolean | null;
  sizeWaiverApprovedBy: string | null;
  blockedBy?: string[];
  converged?: GateConverged;
}

/** The fields after the parser checked that the comment names a gate and a head. */
type IdentifiedGateFields = GateCommentFields & { gate: "draft_gate" | "pre_approval_gate"; headSha: string };

function parseGateReviewCommentFields(body: unknown): IdentifiedGateFields | null {
  if (typeof body !== "string" || body.trim().length === 0) {
    return null;
  }

  const fields: GateCommentFields = {
    gate: null,
    headSha: null,
    verdict: null,
    findingsSummary: null,
    nextAction: null,
    executionMode: null,
    inlineReason: null,
    sizeOutcome: null,
    sizeTouchesT1: null,
    sizeWaiverGranted: null,
    sizeWaiverApprovedBy: null,
  };

  for (const rawLine of body.split(/\r?\n/u)) {
    const stripped = stripGateCommentMarkdown(rawLine);
    if (stripped.length === 0) {
      continue;
    }
    const line = stripped;

    // First-NON-EMPTY-wins per field: the first column-0 match is the genuine
    // structured block. A later free-text field (findings, next action) can
    // embed a spoofed "Verdict: clean" at column 0; capturing only the first
    // match stops that from flipping the field. Enum fields normalize an empty
    // capture (label + whitespace only) to null, so their `=== null` guard
    // stays open for a later genuine line; the two free-text fields do NOT, so
    // an empty capture is checked explicitly and treated as no-capture.
    let match = line.match(/^(?:[-*]\s*)?(?:gate(?:\s+name)?|gate\s+review)\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.gate === null) {
        fields.gate = normalizeGateReviewName(match[1]);
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?(?:head\s+sha(?:\s+reviewed)?|reviewed\s+head\s+sha)\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.headSha === null) {
        fields.headSha = normalizeGateReviewHeadSha(match[1]);
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?verdict\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.verdict === null) {
        fields.verdict = normalizeGateReviewVerdict(match[1]);
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?(?:findings(?:\s+summary)?|summary)\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.findingsSummary === null) {
        const candidate = match[1].trim();
        // Empty capture treated as no-capture (see first-non-empty-wins above).
        if (candidate.length > 0) {
          fields.findingsSummary = candidate;
        }
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?next\s+action\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.nextAction === null) {
        const candidate = match[1].trim();
        if (candidate.length > 0) {
          fields.nextAction = candidate;
        }
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?execution\s+mode\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.executionMode === null) {
        const rest = match[1].trim();
        // Split on the first em-dash / en-dash / " - " separator to recover an
        // optional inline reason: "inline_single_agent — <reason>".
        const sepMatch = rest.match(/^(.*?)\s*(?:[—–]|\s-\s)\s*(.*)$/u);
        const modeToken = sepMatch ? sepMatch[1].trim() : rest;
        const reasonToken = sepMatch ? sepMatch[2].trim() : "";
        fields.executionMode = normalizeGateExecutionMode(modeToken);
        // Only record an inline reason for inline_single_agent; a trailing
        // "— text" on any other mode must not surface an inconsistent pair.
        if (reasonToken.length > 0 && fields.executionMode === "inline_single_agent") {
          fields.inlineReason = reasonToken;
        }
      }
      continue;
    }

    // GATE-COMMENT-BLOCKED-BY: the causes of a `blocked` verdict; an unknown cause is dropped.
    match = line.match(/^(?:[-*]\s*)?blocked\s+by\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.blockedBy === undefined) {
        const causes = match[1].split(",").map((cause) => stripOptionalCodeTicks(cause).toLowerCase()).filter((cause) => (BLOCKED_BY_VALUES as readonly string[]).includes(cause)); // cast: `includes` only compares
        if (causes.length > 0) fields.blockedBy = causes;
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?converged\s*:\s*(.*)$/iu);
    if (match) {
      fields.converged ??= normalizeGateConverged(match[1]);
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?size[\s-]budget\s+outcome\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.sizeOutcome === null) {
        fields.sizeOutcome = normalizeGateSizeOutcome(match[1]);
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?size[\s-]budget\s+t1\s+slice\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.sizeTouchesT1 === null) {
        fields.sizeTouchesT1 = normalizeGateSizeTouchesT1(match[1]);
      }
      continue;
    }

    match = line.match(/^(?:[-*]\s*)?size[\s-]budget\s+waiver\s*:\s*(.+)$/iu);
    if (match) {
      if (fields.sizeWaiverGranted === null) {
        const parsedWaiver = normalizeGateSizeWaiver(match[1]);
        if (parsedWaiver) {
          fields.sizeWaiverGranted = parsedWaiver.granted;
          fields.sizeWaiverApprovedBy = parsedWaiver.approvedBy;
        }
      }
      continue;
    }
  }

  // A `review` verdict carries no draft/pre-approval evidence by design.
  // cast: `has` also answers false for null
  if (NON_EVIDENCE_GATE_NAMES.has(fields.gate as string)) {
    return null;
  }

  if (!fields.gate || !fields.headSha) {
    return null;
  }

  // cast: the check above saw `gate` and `headSha`.
  return fields as IdentifiedGateFields;
}

export function parseGateReviewCommentBody(body: unknown) {
  const parsed = parseGateReviewCommentFields(body);
  if (!parsed || !parsed.verdict || !parsed.findingsSummary || !parsed.nextAction) {
    return null;
  }
  return parsed;
}

export function parseGateReviewCommentMarkerBody(body: unknown) {
  const fields = parseGateReviewCommentFields(body);
  if (!fields || !fields.gate || !fields.headSha) {
    return null;
  }

  return {
    gate: fields.gate,
    headSha: fields.headSha,
    verdict: fields.verdict,
    findingsSummary: fields.findingsSummary,
    nextAction: fields.nextAction,
    executionMode: fields.executionMode,
    inlineReason: fields.inlineReason,
    sizeOutcome: fields.sizeOutcome,
    sizeTouchesT1: fields.sizeTouchesT1,
    sizeWaiverGranted: fields.sizeWaiverGranted,
    sizeWaiverApprovedBy: fields.sizeWaiverApprovedBy,
    ...(fields.converged ? { converged: fields.converged } : {}),
    ...(fields.blockedBy ? { blockedBy: fields.blockedBy } : {}),
    contractComplete: Boolean(fields.verdict && fields.findingsSummary && fields.nextAction),
  };
}

// Which GitHub surface carries a gate verdict; the poster uses it to pick the
// in-place correction endpoint on a same-head rerun (review → PUT
// pulls/{pr}/reviews/{id}; issue comment → PATCH issues/comments/{id}).
// Anything not the review surface (including a payload with no `surface` field)
// is issue_comment. SINGLE definition: a restatement missing a future third
// surface would misroute its body to the issue-comment endpoint.
export function normalizeVerdictSurface(value: unknown): "review" | "issue_comment" {
  return value === "review" ? "review" : "issue_comment";
}

// Only the line directly after the draft_gate header marker counts: finding text can quote the line anywhere else.
const ROUND_STARTED_LINE_RE = /^###\s+Gate review:\s*`draft_gate`\r?\n<!-- dev-loops:gate-findings-review draft_gate [^\r\n]*-->\r?\n<!-- dev-loops:round-started ([0-9T:.+\-Z]+) -->\r?(?:\n|$)/;

type GateCandidate = Omit<IdentifiedGateFields, "blockedBy"> & {
  visible: boolean;
  surface: "review" | "issue_comment";
  commentId: number | null;
  commentUrl: string | null;
  updatedAt: string | null;
  updatedAtMs: number | null;
  arrayIndex: number;
  roundStartedAt?: string | null;
};

// One candidate builder and one newest-wins comparison for both summarizers.
// `extend(parsed)` returns null to skip a comment, else the fields the caller adds or overrides.
function newestGateCandidates<P extends IdentifiedGateFields, E extends object>(
  comments: unknown,
  parseBody: (body: unknown) => P | null,
  extend: (parsed: P) => E | null
) {
  const summary: Record<"draft_gate" | "pre_approval_gate", (GateCandidate & E) | null> = { draft_gate: null, pre_approval_gate: null };
  const entries = Array.isArray(comments) ? comments : [];
  for (let index = 0; index < entries.length; index += 1) {
    const comment = entries[index];
    if (isGateMachineArtifactBody(comment?.body)) {
      continue;
    }
    const parsed = parseBody(comment?.body)!; // `!`: the later `!extra` check skips a null parse
    const extra = parsed ? extend(parsed) : null;
    if (!extra) {
      continue;
    }
    const candidate = {
      visible: true,
      gate: parsed.gate,
      headSha: parsed.headSha,
      verdict: parsed.verdict,
      findingsSummary: parsed.findingsSummary,
      nextAction: parsed.nextAction,
      executionMode: parsed.executionMode ?? null,
      inlineReason: parsed.inlineReason ?? null,
      sizeOutcome: parsed.sizeOutcome ?? null,
      sizeTouchesT1: parsed.sizeTouchesT1 ?? null,
      sizeWaiverGranted: parsed.sizeWaiverGranted ?? null,
      sizeWaiverApprovedBy: parsed.sizeWaiverApprovedBy ?? null,
      ...(parsed.converged ? { converged: parsed.converged } : {}),
      surface: normalizeVerdictSurface(comment?.surface),
      commentId: Number.isInteger(comment?.id) ? comment.id : null,
      commentUrl: trimmedOrNull(comment?.html_url),
      updatedAt: typeof (comment?.updated_at ?? comment?.updatedAt) === "string"
        ? (comment.updated_at ?? comment.updatedAt).trim()
        : typeof (comment?.created_at ?? comment?.createdAt) === "string"
          ? (comment.created_at ?? comment.createdAt).trim()
          : null,
      updatedAtMs: normalizeTimestamp(comment?.updated_at ?? comment?.updatedAt ?? comment?.created_at ?? comment?.createdAt),
      arrayIndex: index,
      ...(parsed.gate === "draft_gate" ? { roundStartedAt: ROUND_STARTED_LINE_RE.exec(comment.body)?.[1] ?? null } : {}),
      ...extra,
    };

    const current = summary[parsed.gate];
    if (!current || (candidate.updatedAtMs ?? -1) > (current.updatedAtMs ?? -1) || ((candidate.updatedAtMs ?? -1) === (current.updatedAtMs ?? -1) && candidate.arrayIndex > current.arrayIndex)) {
      summary[parsed.gate] = candidate;
    }
  }
  return summary;
}

export function summarizeGateReviewComments(comments: unknown) {
  return newestGateCandidates(comments, parseGateReviewCommentBody, () => ({}));
}

export function summarizeGateReviewCommentMarkers(comments: unknown, { headSha }: { headSha?: string | null } = {}) {
  const normalizedHeadSha = normalizeGateReviewHeadSha(headSha);
  return newestGateCandidates(comments, parseGateReviewCommentMarkerBody, (parsed): { contractComplete: boolean; blockedBy?: string[]; convergedFromHeadSha?: string } | null => {
    // Body-only converged post: a clean, contract-complete draft_gate comment at head A whose valid
    // converged marker names the requested head as its fixer commit is the draft_gate marker for that head.
    const convergedFor = normalizedHeadSha !== null && parsed.gate === "draft_gate" && parsed.verdict === "clean"
      && parsed.contractComplete && parsed.converged?.fixerCommit === normalizedHeadSha;
    if (normalizedHeadSha && parsed.headSha !== normalizedHeadSha && !convergedFor) {
      return null;
    }
    return {
      ...(convergedFor ? { headSha: normalizedHeadSha, convergedFromHeadSha: parsed.headSha } : {}),
      ...(parsed.blockedBy ? { blockedBy: parsed.blockedBy } : {}),
      contractComplete: parsed.contractComplete,
    };
  });
}

/**
 * Resolve the draft-gate round-reset timestamp (ms) used to suppress stale
 * Copilot review rounds from the count. When the draft gate re-passed
 * clean on a DIFFERENT head, only Copilot reviews after that round count
 * toward the round cap. The boundary is the earlier of the round start
 * (`roundStartedAt`) and the verdict post (`updatedAt`), so a review that lands
 * during the round stays; without a parseable `roundStartedAt` it is
 * `updatedAt`. summarizeCopilotReviews drops earlier rounds. Null when no reset applies.
 * Single shared source: detect-pr-gate-coordination-state and
 * request-copilot-review must derive the reset identically.
 */
export function resolveDraftGateRoundResetMs({ draftGate, currentHeadSha }: {
  draftGate?: { verdict?: string | null; headSha?: string | null; updatedAt?: string | null; roundStartedAt?: string | null } | null;
  currentHeadSha?: string | null;
} = {}): number | null {
  const draftGateHeadSha = typeof draftGate?.headSha === "string" ? draftGate.headSha : null;
  const draftGateOnCurrentHead = typeof draftGateHeadSha === "string"
    && typeof currentHeadSha === "string"
    && currentHeadSha.startsWith(draftGateHeadSha);
  if (draftGate?.verdict === "clean"
    && typeof draftGateHeadSha === "string"
    && !draftGateOnCurrentHead
    && typeof draftGate?.updatedAt === "string") {
    const postedMs = normalizeTimestamp(draftGate.updatedAt);
    const startedMs = normalizeTimestamp(draftGate.roundStartedAt);
    return postedMs !== null && startedMs !== null ? Math.min(startedMs, postedMs) : postedMs;
  }
  return null;
}

export function summarizeCopilotReviews(reviews: unknown, { headSha, draftGateResetAtMs }: { headSha?: string | null; draftGateResetAtMs?: number | null } = {}) {
  const allReviews = Array.isArray(reviews) ? reviews : [];
  // Exact sanctioned reviewer only (ADR 0238): a `copilot-*` lookalike's review body never reaches the judge.
  const copilotReviews = allReviews.filter((review) => isSanctionedCopilotReviewerLogin(review?.author?.login ?? review?.user?.login));

  // When draft gate has re-passed on a different head, only reviews after the
  // boundary that resolveDraftGateRoundResetMs returns count.
  const effectiveReviews = draftGateResetAtMs != null && draftGateResetAtMs > 0
    ? copilotReviews.filter((review) => {
        const state = typeof review?.state === "string" ? review.state.toUpperCase() : "";
        const reviewCommitSha = extractReviewCommitSha(review);
        const reviewOnCurrentHead = headSha !== null && reviewCommitSha === headSha;
        // Always retain PENDING reviews on the current head so
        // hasPendingReviewOnCurrentHead stays accurate even when
        // submittedAt is null (common for PENDING GitHub reviews).
        if (state === "PENDING" && reviewOnCurrentHead) {
          return true;
        }
        const submittedAtMs = normalizeTimestamp(review?.submittedAt ?? review?.submitted_at);
        return submittedAtMs !== null && submittedAtMs > draftGateResetAtMs;
      })
    : copilotReviews;

  let hasPendingReviewOnCurrentHead = false;
  let hasSubmittedReviewOnCurrentHead = false;
  let latestSubmittedReviewOnCurrentHeadAt = null;
  let latestErrorReviewOnCurrentHeadAt = null;
  let errorReviewCountOnCurrentHead = 0;
  let hasBodyFindingOnCurrentHead = false;
  // The id of the review whose body set hasBodyFindingOnCurrentHead: the
  // review a copilot-body-disposition record must name to clear the finding.
  // Updated on every branch that updates hasBodyFindingOnCurrentHead so the two
  // never drift.
  let bodyFindingReviewId = null;
  let completedCopilotReviewRounds = 0;

  for (const review of effectiveReviews) {
    // An error review is no review (ADR 0114): it stays in copilotReviews so a
    // watcher sees it arrive, but it sets no round and no current-head fact.
    // Its timestamp still feeds latestCopilotReviewOnCurrentHeadAt, which only
    // the request-settle reconciliation reads.
    if (isCopilotErrorReview(review)) {
      const errorAt = review?.submittedAt ?? review?.submitted_at;
      if (headSha !== null && extractReviewCommitSha(review) === headSha) {
        errorReviewCountOnCurrentHead += 1;
        if (typeof errorAt === "string" && (latestErrorReviewOnCurrentHeadAt === null || errorAt > latestErrorReviewOnCurrentHeadAt)) {
          latestErrorReviewOnCurrentHeadAt = errorAt;
        }
      }
      continue;
    }
    const state = typeof review?.state === "string" ? review.state.toUpperCase() : "";
    const reviewCommitSha = extractReviewCommitSha(review);
    const reviewOnCurrentHead = headSha !== null && reviewCommitSha === headSha;

    if (SUBMITTED_REVIEW_STATES.has(state)) {
      completedCopilotReviewRounds += 1;
    }

    if (!reviewOnCurrentHead) {
      continue;
    }

    if (state === "PENDING") {
      hasPendingReviewOnCurrentHead = true;
      continue;
    }

    if (SUBMITTED_REVIEW_STATES.has(state)) {
      hasSubmittedReviewOnCurrentHead = true;
      const submittedAt = typeof review?.submittedAt === "string"
        ? review.submittedAt
        : (typeof review?.submitted_at === "string" ? review.submitted_at : null);
      const reviewId = review?.id !== null && review?.id !== undefined ? String(review.id) : null;
      if (submittedAt !== null && (latestSubmittedReviewOnCurrentHeadAt === null || submittedAt > latestSubmittedReviewOnCurrentHeadAt)) {
        latestSubmittedReviewOnCurrentHeadAt = submittedAt;
        hasBodyFindingOnCurrentHead = copilotReviewBodySignalsChanges(state, review?.body);
        bodyFindingReviewId = hasBodyFindingOnCurrentHead ? reviewId : null;
      } else if (submittedAt === latestSubmittedReviewOnCurrentHeadAt) {
        // Equal-timestamp (or both-null) tie on the same head: fail toward
        // surfacing so array order never silently drops a finding. When two
        // tied reviews both signal, no single review owns the finding, so
        // bodyFindingReviewId is null and no disposition record can clear it.
        const tieSignals = copilotReviewBodySignalsChanges(state, review?.body);
        if (tieSignals) {
          bodyFindingReviewId = hasBodyFindingOnCurrentHead ? null : reviewId;
        }
        hasBodyFindingOnCurrentHead = hasBodyFindingOnCurrentHead || tieSignals;
      }
    }
  }

  return {
    copilotReviews,
    effectiveCopilotReviews: effectiveReviews,
    copilotReviewIds: copilotReviews
      .map((review) => review?.id)
      .filter((id) => id !== null && id !== undefined)
      .map((id) => String(id)),
    copilotReviewPresent: copilotReviews.length > 0,
    completedCopilotReviewRounds,
    hasPendingReviewOnCurrentHead,
    hasSubmittedReviewOnCurrentHead,
    latestSubmittedReviewOnCurrentHeadAt,
    // Latest current-head Copilot review timestamp including error reviews.
    latestCopilotReviewOnCurrentHeadAt: [latestSubmittedReviewOnCurrentHeadAt, latestErrorReviewOnCurrentHeadAt]
      .filter((at) => at !== null).sort().at(-1) ?? null,
    // Current-head Copilot error reviews, from the same reset-filtered set as
    // every other fact here (ADR 0114 bounded retry).
    errorReviewCountOnCurrentHead,
    hasBodyFindingOnCurrentHead,
    bodyFindingReviewId,
  };
}
