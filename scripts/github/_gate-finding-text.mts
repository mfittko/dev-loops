// Pure text helpers for gate findings: sentence-boundary cuts, per-field caps,
// the filler-phrase lint, the same-defect merge rule, the escape functions, and
// the finding line, label, fingerprint and marker.

import { createHash } from "node:crypto";
import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { wrapOperatorOwnedPhrases } from "@dev-loops/core/github/operator-owned-lines";
import { JUDGE_DISPOSITIONS, normalizeSeverity, resolveFindingFile, severityRank } from "@dev-loops/core/loop/gate-fanin";

// Per-field caps in characters. The problem cap is the summary bound. The
// recommendation has its own bound. The durable ledger keeps the full text.
export const PROBLEM_CAP = 400;
export const RECOMMENDATION_CAP = 500;
// The poster's bound on posted gate comment text; the writer applies it to --inline-reason.
export const MAX_GATE_COMMENT_TEXT_LENGTH = 2000;

type Json = any; // parsed JSON: a reviewer or ledger finding

// Marks each index of `text` that lies inside a code span or code fence.
function codeMask(text: string) {
  const mask = new Array(text.length).fill(false);
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") { i += 1; continue; }
    let run = 1;
    while (text[i + run] === "`") run += 1;
    // A run followed by whitespace is a stray backtick, not a span opener, so
    // it cannot pair with the opener of the next real span.
    if (run === 1 && i + run < text.length && /\s/.test(text[i + run])) { i += run; continue; }
    // A run of backticks closes at the next run of the same length; an
    // unclosed run is plain text.
    const closer = text.indexOf("`".repeat(run), i + run);
    if (closer === -1) { i += run; continue; }
    const end = closer + run;
    for (let k = i; k < end; k += 1) mask[k] = true;
    i = end;
  }
  return mask;
}

// A `.` that ends a bare list number (`1.`) or a known abbreviation is not a
// sentence end. ponytail: fixed abbreviation list, extend when a new one splits.
const ABBREVIATION_TAIL = /(?:^|[.!?]\s+)\d+$|(?:^|\n)[ \t]*\d+$|(?:^|\s)(?:e\.g|i\.e|vs|etc|cf)$/i;

// Indices just after each sentence end: `.`, `!` or `?` outside code, followed
// by whitespace or the end of the text.
function sentenceEnds(text: string) {
  const mask = codeMask(text);
  const ends = [];
  for (let i = 0; i < text.length; i += 1) {
    if (mask[i] || !".!?".includes(text[i])) continue;
    if (i + 1 !== text.length && !/\s/.test(text[i + 1])) continue;
    if (text[i] === "." && i + 1 !== text.length && ABBREVIATION_TAIL.test(text.slice(0, i))) continue;
    ends.push(i + 1);
  }
  // A newline that starts a numbered list line also ends the previous step,
  // so an unpunctuated newline list splits at each marker.
  const marker = /\n(?=[ \t]*\d+[.)]\s)/g;
  for (let m = marker.exec(text); m; m = marker.exec(text)) {
    if (!mask[m.index] && !ends.includes(m.index)) ends.push(m.index);
  }
  ends.sort((a, b) => a - b);
  return ends;
}

// The first sentence of `text`, or all of it when no sentence end exists. Skips code spans and abbreviations.
export function firstSentence(text: string) {
  const [end] = sentenceEnds(text);
  return end === undefined ? text : text.slice(0, end);
}

// Cuts `text` to at most `cap` characters at the last sentence boundary that
// fits. Never splits a code span or fence. With no sentence boundary inside the
// cap, cuts at the last whitespace outside code and appends an ellipsis.
export function cutAtSentence(text: unknown, cap: number) {
  const trimmed = String(text).trim();
  if (trimmed.length <= cap) return { text: trimmed, cut: false };
  const fitting = sentenceEnds(trimmed).filter((end) => end <= cap);
  if (fitting.length > 0) return { text: trimmed.slice(0, fitting[fitting.length - 1]).trim(), cut: true };
  const mask = codeMask(trimmed);
  // The ellipsis takes one character, so cut inside cap - 1 to keep the hard cap.
  const room = cap - 1;
  for (let i = room; i > 0; i -= 1) {
    if (/\s/.test(trimmed[i]) && !mask[i]) return { text: `${trimmed.slice(0, i).trim()}…`, cut: true };
  }
  // No whitespace outside code before cap. If cap lands inside a code span,
  // cut before the span starts.
  let end = room;
  if (mask[room]) while (end > 0 && mask[end - 1]) end -= 1;
  return { text: `${trimmed.slice(0, end).trim()}…`, cut: true };
}

// Reviewer filler the style rules forbid. The lint flags and never rewrites.
const FILLER_PATTERNS = [
  /\bit is worth (?:noting|mentioning)\b/i,
  /\bit should be noted\b/i,
  /\bnote that\b/i,
  /\bthis (?:pr|change|diff|commit|patch) (?:adds|introduces|changes|updates|refactors|modifies)\b/i,
  /\bin summary\b/i,
  /\bto summari[sz]e\b/i,
  /\bI (?:think|believe)\b/i,
  /\bit seems\b/i,
  /\bperhaps\b/i,
  /\byou (?:might|may) want to\b/i,
  /\bhope this helps\b/i,
  /\blet me know\b/i,
];

export function lintFillerPhrases(text: unknown) {
  const source = String(text);
  const matches = [];
  for (const pattern of FILLER_PATTERNS) {
    const found = pattern.exec(source);
    if (found) matches.push({ phrase: found[0], index: found.index });
  }
  return matches.sort((a, b) => a.index - b.index);
}

// The one summary normalization fingerprintFinding and isSameDefect share:
// lowercase, every non-alphanumeric run collapsed to one space, trimmed.
export function normalizeFindingSummary(summary: unknown) {
  return String(summary).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Same-defect rule for the pre-post merge. Two findings merge only when ALL of:
//   1. they resolve the same file (a finding with no file never merges),
//   2. their lines are equal, or both lines are absent,
//   3. they are both questions or both non-questions,
//   4. they carry the same judgeDisposition (both absent counts as the same),
//      and the same remedyKind (so the evidence-only label never depends on member order),
//   5. both carry an equal defectKey, or neither carries one and their
//      normalized summaries are identical. A key on one finding only blocks it.
// The rule is conservative: a missed merge only costs an extra thread.
const hasDefectKey = (finding: Json) => typeof finding.defectKey === "string" && finding.defectKey.length > 0;
export function isSameDefect(a: Json, b: Json) {
  const fileA = resolveFindingFile(a);
  if (!fileA || fileA !== resolveFindingFile(b)) return false;
  const lineA = Number.isInteger(a.line) ? a.line : null;
  const lineB = Number.isInteger(b.line) ? b.line : null;
  if (lineA !== lineB) return false;
  // A finding without a summary renders as its own unparseable row.
  if (typeof a.summary !== "string" || !a.summary.trim() || typeof b.summary !== "string" || !b.summary.trim()) return false;
  if ((a.severity === "question") !== (b.severity === "question")) return false;
  if ((a.judgeDisposition ?? null) !== (b.judgeDisposition ?? null)) return false;
  if ((a.remedyKind ?? null) !== (b.remedyKind ?? null)) return false;
  if (hasDefectKey(a) || hasDefectKey(b)) return a.defectKey === b.defectKey;
  return normalizeFindingSummary(a.summary) === normalizeFindingSummary(b.summary);
}

// Groups same-defect findings. Every group of one is returned unchanged. A
// merged group is the highest-severity finding (first wins a tie) plus
// `mergedFindings` (every member, in input order), so the renderer keeps each
// member's fingerprint and angle.
export const MAX_MERGED_MEMBERS = 8;
export function mergeSameDefectFindings(findings: Json[]) {
  const groups: Json[][] = [];
  for (const finding of findings) {
    // Cap group size so every member marker stays inside the thread-body excerpt the suppression read uses.
    const group = groups.find((members) => members.length < MAX_MERGED_MEMBERS && isSameDefect(members[0], finding));
    if (group) group.push(finding);
    else groups.push([finding]);
  }
  return groups.map((members) => {
    if (members.length === 1) return members[0];
    const primary = members.reduce((best, m) => (severityRank(m.severity) < severityRank(best.severity) ? m : best));
    return { ...primary, operatorVisible: members.some((m) => m.operatorVisible === true), mergedFindings: members };
  });
}

// ---------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------

// Sanitize free text rendered INSIDE an inline backtick code span (`angle`,
// file refs). A code span's content is inert to markdown/HTML (CommonMark
// parses it before link/image/HTML syntax), so only two transforms are still
// needed: strip a literal backtick (would prematurely close the span) and
// collapse embedded whitespace/newlines (would split the Markdown list item).
// The marker delimiters (`<!--`/`-->`) are still entity-encoded despite that
// inertness: findMarkedComment matches the RAW comment body for a line
// starting with the marker BEFORE markdown rendering, so a code-span value
// landing as the first token on its own line must never be able to forge one.
export function sanitizeCodeSpan(value: unknown) {
  return String(value)
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .trim();
}

// Sanitize free text rendered as bare prose (`summary`, `disposition`): unlike
// sanitizeCodeSpan, it is not already inert to markdown/HTML. Composes the
// code-span-safe base plus the neutralization bare prose still needs: raw `<`
// (would pass a live tag through) and markdown link/image brackets
// `[text](url)` / `![alt](url)` (a live link, or an auto-loaded remote image
// and its read-receipt/IP-leak risk). Free text is untrusted producer input.
// Every neutralization is an HTML entity, never a backslash-escape, so a
// value's own literal character can never absorb the escape and turn live
// again. The findings comment and the verdict body share this exact function.
export function sanitizeInline(value: unknown) {
  return wrapInert(sanitizeCodeSpan(value)
    .replace(/</g, "&lt;")
    // Handle plain `[` (not part of `![`) before the image-form pass below,
    // so an image's `[` is told apart from a plain link's `[`.
    .replace(/(?<!!)\[/g, "&#91;")
    .replace(/!\[/g, "!&#91;"));
}

// Callers delete or encode every original backtick first, so a backslash run before a backtick here
// would escape a wrap delimiter and let the next code span render as live HTML. A summon token counts
// as a backtick: sanitizeCopilotSummonTokens wraps it later.
function wrapInert(text: string) {
  return wrapOperatorOwnedPhrases(text).replace(/\\+(?=`|@copilot|\/copilot)/gi, (run) => "&#92;".repeat(run.length));
}

// A backtick, or a summon token that gets one later, would fuse with an adjacent code span's delimiter run.
const OPENS_WITH_DELIMITER_RE = /^(?:`|@copilot|\/copilot)/i;
const CLOSES_WITH_DELIMITER_RE = /(?:`|(?<=^|\W)(?:@copilot|\/copilot[a-z0-9_-]*))$/i;

// Sanitize reviewer prose for a gate surface. A balanced code span of any
// backtick length survives with its content inert (whitespace collapsed to one
// line, `<!--`/`-->` entity-encoded). A span that holds a backtick run longer than its
// delimiter gets a delimiter one backtick longer than its longest inner run. Every other backtick
// (stray, unbalanced, backslash-escaped opener) becomes a numeric character entity, never deleted,
// so the reviewer's text stays complete. Text outside a span gets the same
// neutralization as sanitizeInline, and every bare operator-owned phrase there is
// wrapped in a code span (ADR 0258). Enum-like single-line values keep using
// sanitizeInline, which deletes backticks.
// A run of N backticks opens a span that the next run of exactly N closes. A
// backslash-escaped opener is literal text in CommonMark, so it never opens one.
export const BALANCED_CODE_SPAN_RE =/(?<![`\\])(`+)(?!`)(?!\s)([\s\S]*?[^`])\1(?!`)/g;

function neutralizeMarkerDelimiters(text: string) {
  return text.replace(/\s+/g, " ").replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");
}

function escapeOutsideCodeSpan(segment: string) {
  return wrapInert(neutralizeMarkerDelimiters(segment)
    .replace(/`/g, "&#96;")
    .replace(/</g, "&lt;")
    .replace(/(?<!!)\[/g, "&#91;")
    .replace(/!\[/g, "!&#91;"));
}

export function escapeProse(value: unknown) {
  const text = String(value);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(BALANCED_CODE_SPAN_RE)) {
    const before = escapeOutsideCodeSpan(text.slice(last, match.index));
    // A wrapped operator phrase or summon token starts or ends with a backtick that
    // would fuse with the span's delimiter run, so keep the two runs apart with a space.
    out += CLOSES_WITH_DELIMITER_RE.test(before) ? `${before} ` : before;
    const inner = neutralizeMarkerDelimiters(match[2]).trim();
    // sanitizeCopilotSummonTokens ends a span at an inner run longer than the delimiter.
    const longest = (inner.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
    const delimiter = longest > match[1].length ? "`".repeat(longest + 1) : match[1];
    // A backtick at either edge would fuse with the delimiter run, so pad both
    // sides with one space (CommonMark strips one space from each side).
    const pad = inner.startsWith("`") || inner.endsWith("`") ? " " : "";
    out += inner.length > 0 ? `${delimiter}${pad}${inner}${pad}${delimiter}` : "";
    last = match.index + match[0].length;
    if (OPENS_WITH_DELIMITER_RE.test(escapeOutsideCodeSpan(text.slice(last)))) out += " ";
  }
  out += escapeOutsideCodeSpan(text.slice(last));
  return out.trim();
}

// Entity-encode the two literal delimiters this repo's own machine-artifact
// markers open/close on (`<!--`/`-->`, see gate-verdict-comment.mts's
// GATE_MACHINE_ARTIFACT_MARKER_RE) so a free-text field can never quote one
// at column 0 of a rendered verdict comment and be mistaken for a genuine
// machine artifact by the shared comment summarizers. This covers the
// free-text findings-summary/next-action/--findings-file paths below, which
// render with newlines preserved and no other escaping. The same free text also
// gets every bare operator-owned phrase wrapped in a code span (ADR 0258).
export function encodeMachineArtifactMarkerDelimiters(value: string) {
  return wrapOperatorOwnedPhrases(value.replace(/<!--/gu, "&lt;!--").replace(/-->/gu, "--&gt;"));
}
// Blockquote-prefix every continuation line (2nd line onward) of a newline-preserving
// free-text field (currently only --findings-file content) before it is spliced into
// the rendered comment body. gate-verdict-comment.mts's stripGateCommentMarkdown strips
// `#`/`**` but NOT a leading "> ", so a reviewer-controlled line inside the free
// text — e.g. "Next action: <spoof>" at column 0 — can never reach column 0 of its
// own logical line and match a field regex. Applied AFTER
// truncation/marker-delimiter-encoding so the blockquote markers themselves never
// count against the field's length budget or get re-encoded.
export function blockquoteContinuationLines(value: string) {
  const lines = String(value).split(/\r?\n/u);
  if (lines.length <= 1) {
    return value;
  }
  return [lines[0], ...lines.slice(1).map((line) => `> ${line}`)].join("\n");
}
// Neutralize every HTML comment delimiter (HTML5 also closes a comment on `--!>`).
export function hideCommentDelimiters(text: string) {
  return text.replaceAll("-->", "--&gt;").replaceAll("--!>", "--!&gt;").replaceAll("<!--", "&lt;!--");
}

// ---------------------------------------------------------------------------
// Finding line, labels, fingerprint and marker
// ---------------------------------------------------------------------------

// Label for an act finding whose remedy is evidence, not a file change; shared by every finding renderer (GATE-COMMENT-SINGLE-SURFACE).
export function renderEvidenceOnlyLabel({ judgeDisposition, remedyKind }: Json) {
  return judgeDisposition === "act" && remedyKind === "evidence_only"
    ? " (evidence only, no file change; its criterion stays unproven until the evidence lands)"
    : "";
}

// The defer target and judge reason that follow a rendered disposition: ` (follow-up N) - <reason>` (no `#`: the issue-id guard refuses a bare id in a posted body).
// The reason loses every `judge:` token, so the last ` judge: <word>` on a line stays the genuine disposition
// (the inline-header parser reads the greedy last match; the legacy suffix parser never matches a detail-bearing line).
export function renderJudgeDetail({ judgeReason, followUpIssueNumber }: Json) {
  const target = Number.isInteger(followUpIssueNumber) && followUpIssueNumber > 0 ? ` (follow-up ${followUpIssueNumber})` : "";
  const reason = typeof judgeReason === "string" && judgeReason.trim().length > 0
    ? ` - ${escapeProse(neutralizeBareIssuePrIds(judgeReason)).replace(/judge:/gi, "judge -")}`
    : "";
  return `${target}${reason}`;
}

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
export function renderFindingLine({ severity, angle, summary, judgeDisposition, judgeReason, followUpIssueNumber, remedyKind }: Json) {
  const safeSeverity = sanitizeInline(normalizeSeverity(severity));
  const judgeSuffix = typeof judgeDisposition === "string" && judgeDisposition.trim().length > 0
    ? ` — judge: ${sanitizeInline(judgeDisposition)}${renderJudgeDetail({ judgeReason, followUpIssueNumber })}${renderEvidenceOnlyLabel({ judgeDisposition, remedyKind })}`
    : "";
  return `**${safeSeverity}** (\`${sanitizeCodeSpan(angle)}\`): ${escapeProse(summary).replace(/judge:/gi, "judge -")}${judgeSuffix}`;
}

// The severity dot: the label of a human-mode text and the collapsed block both use it. An unknown severity has none.
export const SEVERITY_EMOJI: Readonly<Record<string, string>> = Object.freeze({
  high: "🔴",
  medium: "🟠",
  low: "🟡",
  nit: "⚪",
  question: "🔵",
});

const HUMAN_LEADS: Record<string, string> = { high: "High (blocking):", medium: "Medium:", low: "Low:", nit: "Nit:", question: "Question:" };

// The label a human-mode text opens with: the severity dot and the bold severity word, or null for a severity with no lead.
export const humanLeadLabel = (severity: Json) => (Object.hasOwn(HUMAN_LEADS, severity) ? `${SEVERITY_EMOJI[severity]} **${HUMAN_LEADS[severity]}**` : null);
export const stripHumanLead = (summary: unknown) => String(summary).replace(/^\s*(?:blocking|suggestion|nit|question):\s*/iu, "");

// Prose of one human-mode sentence: the text cut at its cap (a cut remainder stays in the ledger), ended with a full stop and prose-escaped.
export const humanSentence = (text: unknown, cap: number) => {
  const cut = cutAtSentence(String(text).replace(/\s+/g, " "), cap).text;
  return escapeProse(/[.!?…]$/u.test(cut) ? cut : `${cut}.`);
};

// Slugs a marker field to a single safe token: a stray space would split the
// marker into unparseable garbage, and an over-long value would push it past
// list-review-threads.mjs's 200-char listing excerpt, silently hiding the
// thread from disposition and the unresolved-thread gate check.
const MARKER_FIELD_MAX_CHARS = 40;

function slugForMarker(value: unknown) {
  const slug = String(value).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const bounded = slug.length > MARKER_FIELD_MAX_CHARS ? slug.slice(0, MARKER_FIELD_MAX_CHARS) : slug;
  return bounded.length > 0 ? bounded : "unknown";
}

// A thread or body-filed finding is deferred (and may be filed on the deferral
// comment target) only when the judge disposed its cluster `defer`. Severity
// and round never decide: the medium fix window is a judge input. An
// unjudged finding, or any other judge disposition, is never deferred here.
export function isDeferredAtRound(judgeDisposition: unknown) {
  return judgeDisposition === "defer";
}

// Per-finding suppression + disposition marker. Deliberately carries no `gate`
// field: the fingerprint dedupe is intentionally cross-gate (a draft-gate
// deferral suppresses re-raising the same finding at pre-approval too).
// `disposition` is optional: pass "deferred" only when the finding is disposed
// as deferred at render time (a body-filed finding, which never gets its own
// resolvable thread, must be stamped up front). FINDING_MARKER_RE
// (_finding-markers.mjs) only accepts the literal `deferred` here, so throw at the one place the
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
// `judge` is the judge disposition of the finding (FINDING_MARKER_RE, _finding-markers.mts, reads it).
export function buildFindingMarker({ fp, severity, angle, round, operatorVisible, disposition, issue, judge }: Record<string, any>) {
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
  return `<!-- dev-loops:finding ${fp} severity=${slugForMarker(severity)} angle=${slugForMarker(angle)} round=${round}${operatorVisibleField}${dispositionField}${issueField} -->${JUDGE_DISPOSITIONS.includes(judge) ? `<!-- dev-loops:judge ${judge} -->` : ""}`;
}

// 16-hex sha256 over path + normalized summary. Line is deliberately excluded
// (it drifts across heads); angle/severity are excluded (a cross-gate or
// cross-severity re-raise of the same underlying finding must still dedupe).
// files[0] is trimmed here too (readGateFindingsLedger also normalizes it)
// for any other caller of this function.
export function fingerprintFinding(finding: Json) {
  const filePath = Array.isArray(finding.files) && finding.files.length > 0 ? String(finding.files[0]).trim() : "";
  const normalizedSummary = normalizeFindingSummary(finding.summary);
  return createHash("sha256").update(`${filePath}|${normalizedSummary}`).digest("hex").slice(0, 16);
}
