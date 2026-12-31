// Pure text helpers for the inline gate-finding layout: sentence-boundary
// cuts, per-field caps, the filler-phrase lint, and the same-defect merge
// rule. Everything here works on raw reviewer text, before any sanitizer runs.

import { createHash } from "node:crypto";
import { resolveFindingFile, severityRank } from "@dev-loops/core/loop/gate-fanin";

// Per-field caps in characters. The problem cap is the summary bound. The
// recommendation has its own bound. The durable ledger keeps the full text.
export const PROBLEM_CAP = 400;
export const RECOMMENDATION_CAP = 500;
// The poster's bound on posted gate comment text; the writer applies it to --inline-reason.
export const MAX_GATE_COMMENT_TEXT_LENGTH = 2000;

// Marks each index of `text` that lies inside a code span or code fence.
function codeMask(text) {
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
function sentenceEnds(text) {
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
export function firstSentence(text) {
  const [end] = sentenceEnds(text);
  return end === undefined ? text : text.slice(0, end);
}

// Cuts `text` to at most `cap` characters at the last sentence boundary that
// fits. Never splits a code span or fence. With no sentence boundary inside the
// cap, cuts at the last whitespace outside code and appends an ellipsis.
export function cutAtSentence(text, cap) {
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

export function lintFillerPhrases(text) {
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
export function normalizeFindingSummary(summary) {
  return String(summary).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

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

// Same-defect rule for the pre-post merge. Two findings merge only when ALL of:
//   1. they resolve the same file (a finding with no file never merges),
//   2. their lines are equal, or both lines are absent,
//   3. they are both questions or both non-questions,
//   4. they carry the same judgeDisposition (both absent counts as the same),
//      and the same remedyKind (so the evidence-only label never depends on member order),
//   5. both carry an equal defectKey, or neither carries one and their
//      normalized summaries are identical. A key on one finding only blocks it.
// The rule is conservative: a missed merge only costs an extra thread.
const hasDefectKey = (finding) => typeof finding.defectKey === "string" && finding.defectKey.length > 0;
export function isSameDefect(a, b) {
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
export function mergeSameDefectFindings(findings) {
  const groups = [];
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
