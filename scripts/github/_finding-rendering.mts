// The text of a finding, and the readers for texts of earlier versions. No effects: this module
// imports no file, process or GitHub module.

import { sanitizeCopilotSummonTokens } from "@dev-loops/core/github/copilot-helpers";
import { wrapOperatorOwnedPhrases } from "@dev-loops/core/github/operator-owned-lines";
import { normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import {
  PROBLEM_CAP,
  RECOMMENDATION_CAP,
  buildFindingMarker,
  cutAtSentence,
  escapeProse,
  fingerprintFinding,
  humanLeadLabel,
  humanSentence,
  normalizeFindingSummary,
  renderEvidenceOnlyLabel,
  renderJudgeDetail,
  sanitizeCodeSpan,
  sanitizeInline,
  stripHumanLead,
} from "./_gate-finding-text.mts";

/** A finding as the renderer gets it: loose data that each function checks where it reads it. */
type Loose = Record<string, any>;
type HiddenField = { label: string; text: string; code?: boolean };

function hasRecommendation(finding: Loose) {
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

function neutralizeHeaderSeparator(angle: string) {
  return angle.replace(MIDDLE_DOT_ENTITY_RE, HEADER_SEPARATOR_TOKEN).replace(/\u00b7/g, HEADER_SEPARATOR_TOKEN);
}

// Code-like content: multi-line text, a shell prompt, or braces. A bare `;` or
// `()` is common in prose that names a call, so neither counts.
const LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029]/;
function isCodeLike(text: string) {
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
function dropOpenCodeSpan(text: string) {
  let open: { start: number; length: number } | null = null;
  for (const run of text.matchAll(/`+/g)) {
    if (open === null) open = { start: run.index, length: run[0].length };
    else if (run[0].length === open.length) open = null;
  }
  return open === null ? text : text.slice(0, open.start).trimEnd();
}

function boundDetailsText(text: string, fieldCount: number, { prose = false } = {}) {
  const max = Math.min(DETAILS_FIELD_MAX_CHARS, Math.floor(DETAILS_TOTAL_MAX_CHARS / fieldCount));
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return `${prose ? dropOpenCodeSpan(head) : head} [cut]`;
}

// Entity-encodes comment delimiters so untrusted text cannot forge a marker.
function encodeCommentDelimiters(text: string) {
  return text.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
}

// Fence longer than any backtick run in the untrusted content, so the content
// cannot close the block. Every line is indented so no content line starts at
// column 0, where line-anchored marker and field regexes read. Lines split on
// every line terminator the m-flag `^` honors, and comment delimiters are
// entity-encoded so a forged marker cannot start inside the block.
function fenceCode(text: string) {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [`  ${fence}`, ...text.trim().split(LINE_BREAK_RE).map((line) => `  ${encodeCommentDelimiters(line)}`), `  ${fence}`];
}

// A fix sentence, or null when the cap leaves only the ellipsis (an oversized fenced block collapses to one code span with no cut point).
const humanFixSentence = (text: unknown) => {
  const sentence = humanSentence(text as string, RECOMMENDATION_CAP);
  return sentence === "…" ? null : sentence;
};

// A recommendation that is exactly one fenced code block replaces the anchored line: its content as a suggestion block, else null.
function parseSuggestionBlock(recommendation: unknown) {
  const match = /^(([`~])\2{2,})[^\n]*\n([\s\S]*?)\n?\1\2*[ \t]*$/.exec(String(recommendation).trim());
  if (!match || match[3]!.trim() === "" || match[3]!.split(LINE_BREAK_RE).some((line) => line.trimStart().startsWith(match[1]!))) return null;
  const code = match[3]!;
  // One inline body must stay under GitHub's comment limit, so an oversized block falls back to the capped plain sentence.
  if (code.length > DETAILS_FIELD_MAX_CHARS) return null;
  // The author commits this text as written: encoding or wrapping would change it, and a column-0 line must not read as a judge header.
  if (wrapOperatorOwnedPhrases(encodeCommentDelimiters(code)) !== code || code.split(LINE_BREAK_RE).some((line) => parseRenderedJudgeDisposition(line) !== null)) return null;
  const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)));
  return [`${fence}suggestion`, ...code.split(LINE_BREAK_RE), fence];
}

// The visible text of a human-mode inline comment: problem and failing case, then the suggested fix. Nothing collapses.
function renderHumanInlineText(finding: Loose, members: Loose[], severity: string, judgeWording: boolean) {
  const suggestion = hasRecommendation(finding) && Number.isInteger(finding.line) ? parseSuggestionBlock(finding.recommendation) : null;
  const failingCase: string | null = typeof finding.failingCase === "string" && finding.failingCase.trim().length > 0 ? finding.failingCase : null;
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
  if (codeLike) lines.push("", ...fenceCode(boundDetailsText(wrapOperatorOwnedPhrases(encodeCommentDelimiters(failingCase!)), 1)));
  if (fixes.length > 0 || suggestion !== null) {
    lines.push("", `**Suggested fix:**${fixes.length > 0 ? ` ${fixes.join(" ")}` : ""}`, ...(suggestion ?? []));
  }
  return lines;
}

// humanLead: the human-mode layout. The header line moves into a hidden comment block; the visible text is a bold severity lead, the problem and failing case, a blank line and the suggested fix.
// judgeWording (human layout): the poster sets it when the comment is the only inline comment of its judged cluster, so the judge's problem and fix replace the reviewer's text.
export function renderInlineCommentBody(finding: Loose, { round, humanLead = false, judgeWording = false }: { round: number; humanLead?: boolean; judgeWording?: boolean }) {
  // Normalized ONCE and reused for both the marker and the header: a legacy-spelled severity must never
  // render its retired spelling here while its own marker parses back as the
  // canonical one.
  const severity = normalizeSeverity(finding.severity) as string;
  // A merged comment (see mergeSameDefectFindings) carries one marker per
  // member so every member's fingerprint stays suppressible; the primary's
  // marker is first, which is the one FINDING_MARKER_RE and the thread
  // reconciliation read. `ov=1` rides each member's own explicit
  // operator-visibility signal. Members of a keyless merge share one
  // fingerprint, so the primary's own member entry is skipped by its
  // fingerprint, severity and angle, never by fingerprint alone.
  const members: Loose[] = Array.isArray(finding.mergedFindings) ? finding.mergedFindings : [finding];
  const markers: string[] = [];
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
      judge: member.judgeDisposition,
    } as Parameters<typeof buildFindingMarker>[0]));
  }
  const angles = [...new Set(members.map((member) => neutralizeHeaderSeparator(escapeProse(member.angle))))].join(", ");
  const judge = typeof finding.judgeDisposition === "string" && finding.judgeDisposition.trim().length > 0
    ? ` · judge: ${sanitizeInline(finding.judgeDisposition)}${renderJudgeDetail(finding as Parameters<typeof renderJudgeDetail>[0])}${renderEvidenceOnlyLabel(finding as Parameters<typeof renderEvidenceOnlyLabel>[0])}`
    : "";
  const header = `**${sanitizeInline(severity)}** · ${angles}${judge}`;
  // The hidden header block keeps the agent-facing data, so the human layout needs no collapsed block.
  if (humanLead) {
    return sanitizeCopilotSummonTokens([...markers, "<!--", encodeCommentDelimiters(header).replaceAll(">", "&gt;"), "-->", ...renderHumanInlineText(finding, members, severity, judgeWording)].join("\n"));
  }
  const lines = [...markers, header];
  // File and line references render as inline code right under the header.
  // The line ref belongs to the first file, the anchor the comment sits on.
  const refFiles: string[] = Array.isArray(finding.files) && finding.files.length > 0
    ? finding.files
    : typeof finding.file === "string" && finding.file.length > 0 ? [finding.file] : [];
  const lineRef = Number.isInteger(finding.line) ? `:${finding.line}` : "";
  lines.push(...(refFiles.length > 0 ? [refFiles.map((f, i) => `\`${sanitizeCodeSpan(f)}${i === 0 ? lineRef : ""}\``).join(", ")] : []));
  // The visible part is condensed: one short Problem and one short Fix. A cut
  // field keeps its capped text visible and only the remainder goes under
  // Details; the failing case lives wholly under Details. Nothing visible repeats.
  const hiddenFields: HiddenField[] = [];
  const remainderOf = (full: unknown, visible: string) => {
    const shown = visible.endsWith("…") ? visible.slice(0, -1) : visible;
    return String(full).trim().slice(shown.length).trim();
  };
  const capped = (text: unknown, cap: number, label: string) => {
    const result = cutAtSentence(text as string, cap);
    if (result.cut) hiddenFields.push({ label: `${label} (continued)`, text: remainderOf(text, result.text) });
    return escapeProse(result.text);
  };
  const fixText = (text: unknown, label: string) => capped(String(text).replace(/\s+/g, " "), RECOMMENDATION_CAP, label);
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

// ---------------------------------------------------------------------------
// Readers for posted texts
// ---------------------------------------------------------------------------

// The ` — judge: <disposition>` suffix renderFindingLine stamps onto a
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
const EVIDENCE_ONLY_LABEL_PATTERN = renderEvidenceOnlyLabel({ judgeDisposition: "act", remedyKind: "evidence_only" }).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const RENDERED_HEADER_JUDGE_DISPOSITION_RE = new RegExp(`^\\*\\*[a-z][a-z0-9_-]*\\*\\* · [^\\n]* · judge: ([a-z][a-z0-9_-]*)(?: \\(follow-up \\d+\\))?(?: - [^\\n]*)?(?:${EVIDENCE_ONLY_LABEL_PATTERN})?$`, "mu");

export function parseRenderedJudgeDisposition(body: unknown) {
  const match = typeof body === "string"
    ? (body.match(RENDERED_HEADER_JUDGE_DISPOSITION_RE) ?? body.match(RENDERED_JUDGE_DISPOSITION_RE))
    : null;
  return match ? match[1]!.toLowerCase() : null;
}

// A severity/round rule only selects an eligible disposition boundary, not a
// per-finding reason to close, so every resolve-without-fix reply must record
// the rendered finding summary rather than a bare severity label (GATE-EXEC-THREAD-DISPOSITION).
export function extractFindingSummary(body: unknown) {
  // The fixed inline layout carries the summary on its `**Problem:**` line, the human layout on its bold lead line;
  // a body posted before that layout keeps the single-line form.
  const match = typeof body === "string"
    ? (body.match(/^\*\*Problem:\*\*\s+(.+)$/mu) ?? body.match(/^\S+ \*\*(?:High \(blocking\)|Medium|Low|Nit|Question):\*\*[ \t]+(.+)$/mu) ?? body.match(/^\*\*[^*\n]+\*\*\s+\(`[^`\n]+`\):\s+(.+)$/mu) ?? body.match(/^(?:\*\*)?(?:blocking|suggestion|nit|question):(?:\*\*)?\s+(.+)$/mu))
    : null;
  const summary = match?.[1]?.replace(/\s+— judge:.*$/u, "").trim();
  if (!summary) {
    throw new Error("GATE-EXEC-THREAD-DISPOSITION violation: selected finding has no parseable finding summary; refuse severity-only closure");
  }
  return summary;
}
