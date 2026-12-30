// The text of a gate verdict, its limits and its digest. No effects: this module
// imports no file, process or GitHub module.

import { neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { sanitizeCopilotSummonTokens } from "@dev-loops/core/github/copilot-helpers";
import { wrapOperatorOwnedPhrases } from "@dev-loops/core/github/operator-owned-lines";
import { QUESTION_DEFER_REASON, SEVERITY_ORDER, normalizeSeverity, resolveFindingFile, severityRank } from "@dev-loops/core/loop/gate-fanin";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import {
  MAX_GATE_COMMENT_TEXT_LENGTH,
  PROBLEM_CAP,
  SEVERITY_EMOJI,
  buildFindingMarker,
  escapeProse,
  fingerprintFinding,
  firstSentence,
  hideCommentDelimiters,
  humanLeadLabel,
  humanSentence,
  isDeferredAtRound,
  mergeSameDefectFindings,
  normalizeFindingSummary,
  renderEvidenceOnlyLabel,
  renderFindingLine,
  renderJudgeDetail,
  sanitizeCodeSpan,
  sanitizeInline,
  stripHumanLead,
} from "./_gate-finding-text.mts";

/** A finding, a ledger item or a render option bag: loose data that each function checks where it reads it. */
type Loose = Record<string, any>;
type Unparseable = { severity: string };
type AngleSection = { angle: string; verdict: string; findings: Loose[]; unparseable: Unparseable[] };

export const DEFAULT_EXECUTION_MODE = "inline_single_agent";
const MAX_GATE_COMMENT_EXCERPT_LENGTH = 120;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export function collapseWhitespace(value: unknown): string {
  return String(value).replace(/\s+/gu, " ").trim();
}
// Content rendered into an ACTUAL posted gate comment (operator --inline-reason,
// --next-action, findings summary, gate evidence note, structured findings render)
// is NEVER truncated — a silent/marker-bearing truncation reads as audit-trail
// corruption. Render in full up to a generous limit; beyond it, fail closed with
// an actionable error naming the over-long field and its limit, so the caller
// shortens the text before retrying.
// Stable machine-checkable tag on the length-bound throw below — consumers
// (e.g. consolidate-fanin.mjs's fitsRenderBudget/angleRenderCost) discriminate
// "over budget" from a shape/producer defect via this code, never by
// pattern-matching the human-readable message, which can be reworded freely.
const POSTED_COMMENT_LIMIT_EXCEEDED_CODE = "GATE_COMMENT_LIMIT_EXCEEDED";
export function isPostedCommentLimitError(err: unknown): boolean {
  return err instanceof Error && (err as Error & { code?: string }).code === POSTED_COMMENT_LIMIT_EXCEEDED_CODE;
}
export function enforcePostedCommentLimit(value: unknown, limit: number, fieldLabel: string, usage = ""): string {
  const text = String(value);
  if (text.length > limit) {
    // A string `usage`, also an empty one, makes the CLI error envelope add its "run with --help" hint; a parsing caller passes its usage text.
    throw Object.assign(
      new Error(
        `${fieldLabel} exceeds ${limit} chars (${text.length} chars); a posted gate comment is never truncated — shorten ${fieldLabel} and retry.`,
      ),
      { usage, code: POSTED_COMMENT_LIMIT_EXCEEDED_CODE },
    );
  }
  return text;
}
// Bound a digest excerpt (a single captured CI/failure log line) to a length
// with a plain ellipsis — NEVER the `…[truncated N chars]` marker, which the
// posted-comment contract forbids from appearing in any posted comment. The
// excerpt is lossy-by-design condensation of captured output (not authored
// prose), so it bounds rather than fails closed.
function boundExcerpt(text: string, limit: number): string {
  const value = String(text);
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

// ---------------------------------------------------------------------------
// Findings summary digest
// ---------------------------------------------------------------------------

function pushUnique(values: string[], value: string): void {
  if (value.length > 0 && !values.includes(value)) {
    values.push(value);
  }
}
function formatValidationCounts(counts: Record<string, number>): string | null {
  const orderedKeys = ["tests", "pass", "fail", "skipped", "todo", "cancelled", "suites"];
  const parts = orderedKeys
    .filter((key) => Number.isInteger(counts[key]))
    .map((key) => `${key}: ${counts[key]}`);
  return parts.length > 0 ? parts.join(", ") : null;
}
function buildVerboseValidationSummary(lines: string[]): string | null {
  const commands: string[] = [];
  const counts: Record<string, number> = Object.create(null);
  let ciLine: string | null = null;
  let failureExcerpt: string | null = null;
  let sawPassedSignal = false;
  for (const rawLine of lines) {
    const line = collapseWhitespace(rawLine.replace(/^[*-]\s*/u, ""));
    if (line.length === 0) {
      continue;
    }
    const commandMatch = line.match(/^(?:>|\$)\s*(.+)$/u);
    if (commandMatch) {
      pushUnique(commands, collapseWhitespace(commandMatch[1]));
      continue;
    }
    const countMatch = line.match(/^(?:ℹ\s*)?(tests|suites|pass|fail|cancelled|skipped|todo)\s*:?\s*(\d+)$/iu);
    if (countMatch) {
      counts[countMatch[1]!.toLowerCase()] = Number.parseInt(countMatch[2]!, 10);
      continue;
    }
    if (
      ciLine === null
      && /\b(?:github\s+ci|ci|checks?|workflow)\b/i.test(line)
      && /\b(?:pass(?:ed)?|green|success(?:ful)?|fail(?:ed)?|red|pending|blocked)\b/i.test(line)
    ) {
      ciLine = boundExcerpt(line, MAX_GATE_COMMENT_EXCERPT_LENGTH);
      continue;
    }
    if (
      failureExcerpt === null
      && (/^✖\s*/u.test(line) || /^FAIL\b/u.test(line) || /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError)\b/u.test(line) || /\bError:/u.test(line))
    ) {
      failureExcerpt = boundExcerpt(line.replace(/^✖\s*/u, ""), MAX_GATE_COMMENT_EXCERPT_LENGTH);
      continue;
    }
    if (/\bpass(?:ed)?\b/i.test(line)) {
      sawPassedSignal = true;
    }
  }
  const parts: string[] = [];
  if (commands.length > 0) {
    parts.push(`commands: ${commands.join(", ")}`);
  }
  const countLine = formatValidationCounts(counts);
  if (countLine) {
    parts.push(countLine);
  }
  if (ciLine) {
    parts.push(`ci: ${ciLine}`);
  }
  const sawStructuredSignal = commands.length > 0 || countLine !== null || ciLine !== null || failureExcerpt !== null;
  if (failureExcerpt) {
    parts.push(`failure excerpt: ${failureExcerpt}`);
  } else if (Number.isInteger(counts.fail) && counts.fail! > 0) {
    parts.push("validation: failed");
  } else if (!countLine && sawPassedSignal && sawStructuredSignal) {
    parts.push("validation: passed");
  }
  return parts.length > 0 ? parts.join("; ") : null;
}
export function summarizeCheckpointVerdictText(value: unknown, limit: number = MAX_GATE_COMMENT_TEXT_LENGTH, usage = ""): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized.length === 0) {
    return "";
  }
  const flat = collapseWhitespace(normalized);
  if (!/[\r\n]/u.test(normalized)) {
    return enforcePostedCommentLimit(flat, limit, "findings summary", usage);
  }
  const lines = normalized.split(/\r?\n/u);
  const verboseSummary = buildVerboseValidationSummary(lines);
  return enforcePostedCommentLimit(verboseSummary ?? flat, limit, "findings summary", usage);
}

// ---------------------------------------------------------------------------
// Markers and the collapsed block
// ---------------------------------------------------------------------------

// The words a posted review shows for an earlier item (ADR 4162); the ledger and the JSON output keep the raw status.
export const PRIOR_ITEM_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({ addressed: "addressed", not_addressed: "still open", not_checked: "not checked" });

// The human-style wrapper of ADR 0335: the opener, then the mechanical review body in a collapsed block.
export const REVIEW_DETAILS_OPEN = "<details>\n<summary>dev-loops review details</summary>\n\n";
export const REVIEW_DETAILS_CLOSE = "\n\n</details>";
// The mechanical body inside the wrapper; a body without the wrapper is returned as it is. The opener cannot hold `<details>` (ADR 3905), so the first wrapper and the last close are the wrapper's own.
export function unwrapReviewDetails(body: string): string {
  // Only a body that ends with the close marker is wrapped, so a manual draft that quotes a wrapped review and adds text after it stays foreign (GATE-REVIEW-SUBMIT-MODES).
  const trimmed = body.trimEnd();
  if (!trimmed.endsWith(REVIEW_DETAILS_CLOSE)) return body;
  const start = body.indexOf(REVIEW_DETAILS_OPEN);
  const end = trimmed.length - REVIEW_DETAILS_CLOSE.length;
  return start >= 0 && end >= start + REVIEW_DETAILS_OPEN.length ? body.slice(start + REVIEW_DETAILS_OPEN.length, end) : body;
}

// The hidden line that opens the human part of a human-mode review body. The opener refusal rejects `<!`, so it marks where the opener ends.
export const HUMAN_REVIEW_BOUNDARY = "<!-- dev-loops:human-review -->";

// The gate-findings-review marker: the round of a review body, scoped to its gate (no
// network round-trip) so the round cross-check can be computed from review
// bodies alone, correctly scoped to THIS gate.
export function buildReviewHeaderMarker({ gate, headSha, round }: Loose): string {
  return `<!-- dev-loops:gate-findings-review ${gate} ${headSha} round=${round} -->`;
}

// The invisible marker of a body-filed finding. The
// marker's fingerprint+disposition=deferred stamp is still load-bearing for
// GATE-EXEC-FINDING-THREADS (collectSuppressedFingerprints, and
// isFileableDeferral/isDeferredAtRound's follow-up-issue tracking, all read
// it back off the posted review body) — removing the now-redundant
// human-readable duplicate must never also drop this marker.
export function buildNonLocatableFindingMarker(finding: Loose, { round, issue }: Loose): string {
  const fp = fingerprintFinding(finding);
  const severity = normalizeSeverity(finding.severity);
  // A nit or high member gets no stamp: those severities are never deferred (GATE-EXEC-THREAD-DISPOSITION).
  const stamp = isDeferredAtRound(finding.judgeDisposition) ? "deferred" : undefined;
  const disposition = severity === "nit" || severity === "high" ? undefined : stamp;
  // Carry the operator-visibility signal onto the marker (ov=1 only when
  // true) so a later reader (the folded-filing pass, close-gate-findings.mjs)
  // can decide fileability without re-reading the ephemeral ledger. Backward
  // compatible: omitted when false/absent, exactly like renderInlineCommentBody.
  return buildFindingMarker({ fp, severity, angle: finding.angle, round, operatorVisible: finding.operatorVisible === true, disposition, issue });
}

const FOLD_GROUPS = ["Deferred", "Rejected", "Not judged"];
function foldGroupOf(finding: Loose): string {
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
export function renderVerdictDetailsBlock({ foldedFindings = [], cleanRosterLine = null, round, pr }: Loose): string {
  const lines: string[] = [];
  for (const group of FOLD_GROUPS) {
    const members = (foldedFindings as Loose[]).filter((f) => foldGroupOf(f) === group);
    if (members.length === 0) continue;
    lines.push(`**${group} (${members.length})**`);
    for (const finding of members) {
      const severity = normalizeSeverity(finding.severity);
      // A deferred entry links its deferral target: the recorded followUpIssueNumber, else the PR.
      const target = Number.isInteger(finding.followUpIssueNumber) && finding.followUpIssueNumber > 0 ? finding.followUpIssueNumber : pr;
      const issue = group === "Deferred" && severity !== "nit" && Number.isInteger(target) && target > 0 ? target : undefined;
      lines.push(buildNonLocatableFindingMarker(finding, { round, issue }));
      // Location prefix: files[0] gets the :line ref, absent files renders no prefix.
      const hasFile = Array.isArray(finding.files) && finding.files.length > 0;
      const lineRef = hasFile && Number.isInteger(finding.line) ? `:${finding.line}` : "";
      const locationPrefix = hasFile ? `\`${sanitizeCodeSpan(finding.files[0])}${lineRef}\` ` : "";
      lines.push(`- ${locationPrefix}${renderFindingLine({ ...finding, severity } as Parameters<typeof renderFindingLine>[0])}`);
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
// The standalone review's human-style body
// ---------------------------------------------------------------------------

// Human-style body (ADR 0335, ADR 3905): the opener, then the mechanical body in a collapsed block.
// A body that already carries the wrapper is unwrapped first, so a pending re-run and the later submit never nest the block.
// On approve the block's Next action line says the PR is approved; the line stays because parseGateReviewCommentBody requires it.
// A human-mode body (ADR 3911) already holds its visible part and its one collapsed block, so it is kept from the boundary line on and only the opener is replaced.
export function wrapHumanReviewBody(opener: string, body: string, { approve = false }: Loose = {}): string {
  const boundary = body.indexOf(HUMAN_REVIEW_BOUNDARY);
  let inner = boundary >= 0 ? body.slice(boundary).trimEnd() : unwrapReviewDetails(body);
  const at = inner.lastIndexOf("**Next action:**");
  if (approve && at >= 0) {
    const eol = inner.indexOf("\n", at);
    inner = `${inner.slice(0, at)}**Next action:** none; the reviewer approved this PR.${eol < 0 ? "" : inner.slice(eol)}`;
  }
  return boundary >= 0 ? `${opener}\n\n${inner}\n` : `${opener}\n\n${REVIEW_DETAILS_OPEN}${inner}${REVIEW_DETAILS_CLOSE}\n`;
}
// The visible part of a human-mode review body (ADR 3911): the boundary line, then "A few more things" (every finding without an inline comment that the judge disposed act or left unjudged) and "Later, not for this PR" (judge defer).
// A judge-rejected finding renders nothing here; it stays in the collapsed block.
// Each section renders one item per judge cluster (integer clusterId, else the finding fingerprint): the highest-severity member, first on a tie, supplies the severity and location, and its judgeTitle (else its summary) is the text.
// The caller drops every member of a cluster that has an inline comment.
export function renderHumanReviewPart(findings: Loose[], { repo, headSha }: Loose): string {
  const item = (finding: Loose) => {
    const severity = normalizeSeverity(finding?.severity);
    const text = stripHumanLead(finding?.judgeTitle ?? finding?.summary ?? "").replace(/\s+/g, " ").trim();
    // A question keeps its whole summary so the reader sees the question itself.
    const sentence = text && severity === "question" ? humanSentence(text, PROBLEM_CAP) : escapeProse(firstSentence(text));
    const location = renderBodyOnlyFindingLocation({ file: resolveFindingFile(finding), line: finding?.line }, { repo, headSha });
    return `- ${humanLeadLabel(severity) ?? "**note:**"} ${sentence || "no summary recorded"}${location}`;
  };
  const primaries = (members: Loose[]) => {
    const groups = new Map<string, Loose>();
    for (const f of members) {
      const key = Number.isInteger(f?.clusterId) ? `cluster:${f.clusterId}` : `finding:${fingerprintFinding({ files: [resolveFindingFile(f) ?? ""], summary: f?.summary })}`;
      const best = groups.get(key);
      if (!best || severityRank(f?.severity) < severityRank(best.severity)) groups.set(key, f);
    }
    return [...groups.values()];
  };
  const list = (title: string, members: Loose[]) => (members.length === 0 ? [] : ["", `**${title}**`, "", ...primaries(members).map(item)]);
  // A question the judge moved from act to defer is about this PR, so it stays with the actionable items.
  const movedQuestion = (f: Loose) => f?.judgeDisposition === "defer" && f.judgeReason === QUESTION_DEFER_REASON && normalizeSeverity(f.severity) === "question";
  return [
    HUMAN_REVIEW_BOUNDARY,
    ...list("A few more things", findings.filter((f) => !f?.judgeDisposition || f.judgeDisposition === "act" || movedQuestion(f))),
    ...list("Later, not for this PR", findings.filter((f) => f?.judgeDisposition === "defer" && !movedQuestion(f))),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Structured findings
// ---------------------------------------------------------------------------

// Thin aliases onto the canonical code-span/prose sanitizer pair
// (_gate-finding-text.mjs's sanitizeCodeSpan/sanitizeInline) — one shared
// implementation so the two files can never drift out of parity. Behavior is
// documented at that owner; sanitizeStructuredCodeSpan renders enum
// labels/paths/refs, sanitizeStructuredInline renders bare labels (severity, angle).
// The finding summary goes through escapeProse, not these.
const sanitizeStructuredCodeSpan = sanitizeCodeSpan;
const sanitizeStructuredInline = sanitizeInline;
// Normalize a single finding object into a deterministic render entry, or null
// when it carries no usable summary.
function normalizeStructuredFinding(f: any): Loose | null {
  if (!f || typeof f !== "object" || Array.isArray(f)) {
    return null;
  }
  // Validated before the empty-summary return so an unparseable entry cannot carry an unchecked remedyKind.
  if (f.remedyKind !== undefined && f.remedyKind !== "evidence_only" && f.remedyKind !== "pr_body") throw new Error(`finding remedyKind must be "evidence_only" or "pr_body"`);
  const summary = typeof f.summary === "string" ? f.summary.trim() : "";
  if (summary.length === 0) {
    return null;
  }
  const entry: Loose = {
    // Alias-normalized so a legacy-spelled input can never render the retired
    // word in a freshly posted comment (sort rank and label stay in sync).
    severity: typeof f.severity === "string" ? normalizeSeverity(f.severity.trim()) : "",
    summary,
  };
  if (typeof f.file === "string" && f.file.trim().length > 0) {
    entry.file = f.file.trim();
  } else if (Array.isArray(f.files)) {
    // Flat consolidated findings (toFindingsLogShape) carry a `files` array
    // rather than a single `file`; surface the first entry as the location ref.
    const file = f.files.find((x: unknown) => typeof x === "string" && x.trim().length > 0);
    if (file) {
      entry.file = file.trim();
    }
  }
  if (typeof f.line === "number" && Number.isFinite(f.line)) {
    entry.line = f.line;
  }
  if (typeof f.disposition === "string" && f.disposition.trim().length > 0) {
    entry.disposition = f.disposition.trim();
  }
  // Preserve the judge's relevance-based dispositions so the
  // structured findings render shows what was consciously not acted on.
  if (typeof f.judgeDisposition === "string" && f.judgeDisposition.trim().length > 0) {
    entry.judgeDisposition = f.judgeDisposition.trim();
  }
  if (typeof f.judgeReason === "string" && f.judgeReason.trim().length > 0) {
    entry.judgeReason = f.judgeReason.trim();
  }
  if (f.remedyKind !== undefined) entry.remedyKind = f.remedyKind;
  if (Number.isInteger(f.followUpIssueNumber) && f.followUpIssueNumber > 0) {
    entry.followUpIssueNumber = f.followUpIssueNumber;
  }
  return entry;
}
// Sort findings by severity (high first, unknown/missing last) for
// deterministic output, preserving input order within a severity.
// severityRank (@dev-loops/core/loop/gate-fanin) is the one rank rule this
// and consolidate-fanin.mjs's angleWorstSeverityRank both share, so the two
// can never drift on how an unknown severity ranks.
function sortStructuredFindings(findings: Loose[]): Loose[] {
  findings.sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity),
  );
  return findings;
}
// Does this item look like a NESTED per-angle entry (consolidateFanin's INPUT
// shape: { angle, verdict?, findings: [...] })? It must carry a `findings`
// ARRAY — that, not the presence of an `angle` string, is what distinguishes a
// per-angle section from a single flat finding.
export function looksLikePerAngleEntry(item: any): boolean {
  return Boolean(item) && typeof item === "object" && !Array.isArray(item) && Array.isArray(item.findings);
}
// Does this item look like a FLAT per-finding entry (consolidateFanin's OUTPUT /
// toFindingsLogShape shape: { severity, summary, angle?, file?/files?, ... })? It
// carries a summary (and typically a severity) but NO nested `findings` array.
function looksLikeFlatFinding(item: any): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return false;
  }
  if (Array.isArray(item.findings)) {
    return false;
  }
  return typeof item.summary === "string" && item.summary.trim().length > 0;
}
// Build a render-ready per-angle section from a nested entry. A missing/blank
// angle is NOT dropped — its findings still matter for the verdict — so it
// renders under a `general` fallback label.
//
// A finding that normalization CANNOT interpret (no usable summary, or not an
// object) is NEVER silently dropped: it is tracked on the section's
// `unparseable` list so the clean-verdict cross-check can still see a
// blocking severity it carries, and the rendered comment can surface it
// explicitly as unparseable — distinguishable from "this finding is not
// blocking". The severity is read straight off the raw finding (when
// present) for that cross-check, without broadening what
// normalizeStructuredFinding accepts.
function buildAngleSectionFromNested(raw: Loose): AngleSection {
  const trimmedAngle = typeof raw.angle === "string" ? raw.angle.trim() : "";
  const angle = trimmedAngle.length > 0 ? trimmedAngle : "general";
  const findings: Loose[] = [];
  const unparseable: Unparseable[] = [];
  for (const f of raw.findings) {
    const entry = normalizeStructuredFinding(f);
    if (entry) {
      findings.push(entry);
    } else if (f !== undefined) {
      // normalizeStructuredFinding rejected this entry (no usable summary, or
      // not an object). A bare `null` still counts: something occupied a
      // findings slot the guard cannot interpret, and dropping it silently is
      // exactly the fail-open this list exists to close. `undefined` (a sparse
      // array hole) is the one non-finding value skipped, since nothing was
      // emitted there at all.
      unparseable.push({ severity: readRawSeverity(f) });
    }
  }
  // renderGateReviewCommentBody re-normalizes an already-normalized section
  // (its structuredFindings argument); preserve any unparseable entries carried
  // on the input so re-normalization can never silently re-drop them.
  // The severity is re-read through readRawSeverity (not copied verbatim) so a
  // non-string severity on a hand-crafted/producer-drift section is coerced to
  // the same canonical vocabulary first-creation uses — never carried as a
  // non-string that normalizeSeverity would skip and the renderer would emit as
  // `[object Object]` (Copilot review feedback).
  if (Array.isArray(raw.unparseable)) {
    for (const u of raw.unparseable) {
      if (u && typeof u === "object") unparseable.push({ severity: readRawSeverity(u) });
    }
  }
  sortStructuredFindings(findings);
  const verdict = typeof raw.verdict === "string" && raw.verdict.trim().length > 0
    ? raw.verdict.trim()
    : (findings.length > 0 || unparseable.length > 0 ? "findings_present" : "clean");
  return { angle, verdict, findings, unparseable };
}
// Read the severity off a raw finding the normalizer rejected, so the
// clean-verdict cross-check can still decide whether an unparseable finding
// carries a blocking severity. Returns the normalized severity string
// (or "" when none is readable); an unknown/typo'd value normalizes to itself
// and then matches no blocking severity, same as a parseable unknown severity.
function readRawSeverity(f: any): string {
  if (!f || typeof f !== "object") return "";
  if (typeof f.severity === "string" && f.severity.trim().length > 0) {
    return normalizeSeverity(f.severity.trim());
  }
  return "";
}
// Group a FLAT per-finding array into per-angle sections, keyed by each
// finding's `.angle` field (findings without an angle are grouped under a
// shared "general" bucket so they are NOT dropped). The verdict for each
// section is derived from whether it carries findings.
function groupFlatFindingsByAngle(input: Loose[]): AngleSection[] {
  const order: string[] = [];
  const byAngle = new Map<string, Loose[]>();
  for (const f of input) {
    const entry = normalizeStructuredFinding(f);
    if (!entry) {
      continue;
    }
    const angle = typeof f.angle === "string" && f.angle.trim().length > 0
      ? f.angle.trim()
      : "general";
    if (!byAngle.has(angle)) {
      byAngle.set(angle, []);
      order.push(angle);
    }
    byAngle.get(angle)!.push(entry);
  }
  const angles: AngleSection[] = [];
  for (const angle of order) {
    const findings = sortStructuredFindings(byAngle.get(angle)!);
    angles.push({
      angle,
      verdict: findings.length > 0 ? "findings_present" : "clean",
      findings,
      // Flat per-finding input that lacks a usable summary is rejected by
      // normalizeStructuredFindings' unrecognized-item guard before this grouping
      // runs, so a flat section never carries an unparseable entry. Kept as an
      // empty array so the section shape matches the nested path and consumers
      // can read `angle.unparseable` uniformly.
      unparseable: [],
    });
  }
  return angles;
}
// Normalize the structured findings input into a deterministic, render-ready
// per-angle shape. Accepts BOTH recognizable shapes without silently zeroing
// findings:
//   1. NESTED per-angle (consolidateFanin INPUT):
//        [{ angle, verdict?, findings: [{ severity, summary, file?, line?, disposition? }] }]
//      → rendered one section per angle.
//   2. FLAT per-finding (consolidateFanin OUTPUT / toFindingsLogShape):
//        [{ severity, summary, angle?, file?|files?, line?, disposition? }]
//      → GROUPED by each finding's `.angle` into per-angle sections.
// Returns null when the input is empty/non-array (caller falls back to the
// free-text summary). THROWS when the input matches NEITHER shape, so a wrong
// input shape can never silently render an all-clean verdict. Exported so
// tests can drive this same parsing/validation without spawning a child
// process (see test/loop/consolidate-fanin.test.mjs).
export function normalizeStructuredFindings(input: unknown): AngleSection[] | null {
  if (!Array.isArray(input) || input.length === 0) {
    return null;
  }
  // A gate verdict comment must NEVER silently hide/drop findings. If ANY item
  // in a non-empty payload is neither a recognizable per-angle entry nor a
  // recognizable flat finding, THROW rather than filter-and-proceed — an
  // unrecognized item (producer drift, malformed entry) could otherwise carry a
  // dropped finding the reviewer never sees.
  const unrecognized = input.filter(
    (item) => !looksLikePerAngleEntry(item) && !looksLikeFlatFinding(item),
  );
  if (unrecognized.length === input.length) {
    throw new Error(
      "--findings-json input is non-empty but matches neither recognized shape: "
      + "a per-angle array ([{ angle, verdict?, findings: [...] }]) or a flat "
      + "per-finding array ([{ severity, summary, angle?, ... }]). Refusing to "
      + "render an all-clean verdict from unrecognized findings.",
    );
  }
  if (unrecognized.length > 0) {
    throw new Error(
      "--findings-json input contains "
      + `${unrecognized.length} of ${input.length} item(s) that match neither a `
      + "per-angle entry (with a nested `findings` array) nor a flat per-finding "
      + "entry (with a non-empty `summary`). Refusing to silently drop them from a "
      + "gate verdict; fix the producer or remove the malformed entries.",
    );
  }
  const nestedCount = input.filter(looksLikePerAngleEntry).length;
  let angles: AngleSection[];
  if (nestedCount > 0) {
    // Treat as per-angle. Any flat items mixed in are ambiguous; reject rather
    // than guess (mixing the two shapes is not a supported producer output).
    if (nestedCount !== input.length) {
      throw new Error(
        "--findings-json input mixes per-angle entries (with a nested `findings` "
        + "array) and flat per-finding entries; supply one shape or the other.",
      );
    }
    angles = [];
    for (const raw of input) {
      angles.push(buildAngleSectionFromNested(raw));
    }
  } else {
    angles = groupFlatFindingsByAngle(input);
  }
  return angles.length > 0 ? angles : null;
}
// Normalize a single flat (ledger/consolidator) finding into the same
// render-ready shape normalizeStructuredFinding produces, but also carrying
// its own `.angle` — flat findings (ledger-surfaced or flattened out of a
// per-angle section) are attributed to exactly one angle, unlike the nested
// per-angle shape where the angle lives on the section, not the finding.
function normalizeFlatFindingWithAngle(raw: any): Loose | null {
  const entry = normalizeStructuredFinding(raw);
  if (!entry) return null;
  if (raw && typeof raw === "object" && typeof raw.angle === "string" && raw.angle.trim().length > 0) {
    entry.angle = raw.angle.trim();
  }
  return entry;
}
// A merged body-only row (see mergeSameDefectFindings): the primary's fields,
// every member angle in the angle suffix, and each distinct summary joined
// with "; ". A group of one normalizes exactly like any other finding.
function normalizeMergedBodyOnlyRow(finding: Loose): Loose | null {
  const entry = normalizeFlatFindingWithAngle(finding);
  if (!entry || !Array.isArray(finding.mergedFindings)) return entry;
  const members = finding.mergedFindings.map((member: unknown) => normalizeFlatFindingWithAngle(member)).filter(Boolean) as Loose[];
  entry.angle = [...new Set(members.map((member) => member.angle).filter(Boolean))].join(", ");
  const summaries = new Map([[normalizeFindingSummary(entry.summary), entry.summary]]);
  for (const member of members) {
    const key = normalizeFindingSummary(member.summary);
    if (!summaries.has(key)) summaries.set(key, member.summary);
  }
  entry.summary = [...summaries.values()].join("; ");
  return entry;
}
// Flatten normalizeStructuredFindings' per-angle sections into the SAME flat
// finding shape normalizeFlatFindingWithAngle produces, so the no-ledger path
// (structuredFindings alone, no finding surface) and the ledger path can share
// one body-only list renderer. Each real finding is tagged with its own
// section's angle; an unparseable entry (never dropped) is tagged
// `unparseable: true` so renderBodyOnlyFindingsList renders its own
// "could not be interpreted" bullet instead of a normal finding line.
export function flattenAnglesForBodyList(angles: Loose[]): Loose[] {
  const flat: Loose[] = [];
  for (const section of angles) {
    for (const f of section.findings) {
      flat.push({ ...f, angle: section.angle });
    }
    for (const u of section.unparseable ?? []) {
      flat.push({ unparseable: true, severity: u.severity, angle: section.angle });
    }
  }
  return flat;
}
// The clean-angle roster: every angle carrying zero findings AND zero
// unparseable entries, in input order, collapsed into one trailing line.
// Returns null (never rendered) when no angle qualifies.
function selectCleanAngles(angles: Loose[]): Loose[] {
  return angles.filter(
    (angle) => angle.findings.length === 0 && (!Array.isArray(angle.unparseable) || angle.unparseable.length === 0),
  );
}
function renderCleanRosterLine(angles: Loose[]): string | null {
  const clean = selectCleanAngles(angles);
  if (clean.length === 0) return null;
  const names = clean.map((angle) => sanitizeStructuredInline(angle.angle)).join(", ");
  return `**Clean (${clean.length}):** ${names}`;
}
// A body-only finding's file:line location: linked to the blob at the head
// SHA when the caller knows `repo`/`headSha` (the ledger path), else the same
// non-linked italic code span the renderer has always used (the no-ledger
// path). The URL's `file` path segment is the RAW (trimmed) value —
// sanitizeStructuredCodeSpan is a display-text transform, not a URL-safe one
// — while the visible backticked text still goes through it.
// URL-encode a finding's `file` for a markdown link DESTINATION: `finding.file`
// is untrusted, so a raw `)` would close the `(...)` destination early and a
// following `[x](url)`/`![x](url)` could forge a live link/image, and a raw
// `#`/`?` would corrupt the URL into a false anchor/query. encodeURI leaves
// exactly `( ) # ?` unencoded on top of the safe set, so those four are
// entity-encoded here as well.
function encodeBlobPathSegment(file: unknown): string {
  // toWellFormed() first: a lone surrogate in the untrusted path makes
  // encodeURI throw URIError, which would otherwise propagate up and crash the
  // whole verdict post (one malformed finding blocking the entire gate comment).
  // It replaces any lone surrogate with U+FFFD so encoding always succeeds.
  return encodeURI(String(file).toWellFormed()).replace(/[()#?]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
function renderBodyOnlyFindingLocation(finding: Loose, { repo, headSha }: Loose = {}): string {
  if (!finding.file) return "";
  const displayFile = sanitizeStructuredCodeSpan(finding.file);
  if (displayFile.length === 0) return "";
  const lineRef = Number.isFinite(finding.line) ? `:${finding.line}` : "";
  if (typeof repo === "string" && repo.trim().length > 0 && typeof headSha === "string" && headSha.trim().length > 0) {
    const anchor = Number.isFinite(finding.line) ? `#L${finding.line}` : "";
    return ` [\`${displayFile}${lineRef}\`](https://github.com/${repo}/blob/${headSha}/${encodeBlobPathSegment(finding.file)}${anchor})`;
  }
  return ` _\`${displayFile}${lineRef}\`_`;
}
// One body-only finding's full bullet line: emoji + severity word, the
// sanitized summary, the file:line location (blob-linked when known), the
// existing disposition/judge suffixes, and the contributing angle in trailing
// brackets. This is the ONE place a body-only finding's full text is rendered
// — degradation under budget pressure (consolidate-fanin.mjs) shortens the
// summary text, never replaces it with an omitted-count/ledger pointer.
function renderBodyOnlyFindingLine(finding: Loose, ctx: Loose): string {
  // Emoji lookup runs on the RAW (normalized-only) severity string — an
  // arbitrary/crafted value simply matches no key and renders no emoji, never
  // a code-injection risk since a Map/object lookup cannot execute a value.
  const emoji = (SEVERITY_EMOJI as Loose)[finding.severity] ?? "";
  // The severity WORD is rendered bare (like angle/summary), so it goes
  // through the same bare-prose sanitizer (sanitizeStructuredInline) a
  // producer other than consolidateFanin could otherwise abuse to forge a
  // markdown link/image (renderer-security regression).
  const safeSeverity = finding.severity ? sanitizeStructuredInline(finding.severity) : "";
  // Build the leading severity marker from whichever of emoji/word is present
  // and join with a single space, so a finding with no emoji (unknown severity)
  // or no severity at all never renders a double space or a dangling " — ".
  const marker = [emoji, safeSeverity].filter(Boolean).join(" ");
  const markerPrefix = marker ? `${marker} — ` : "";
  const summary = escapeProse(finding.summary);
  const location = renderBodyOnlyFindingLocation(finding, ctx);
  const dispositionSuffix = finding.disposition
    ? ` — _\`${sanitizeStructuredCodeSpan(finding.disposition)}\`_`
    : "";
  // Judge relevance-based disposition.
  const judgeSuffix = finding.judgeDisposition
    ? ` — judge: _\`${sanitizeStructuredCodeSpan(finding.judgeDisposition)}\`_${renderJudgeDetail(finding as Parameters<typeof renderJudgeDetail>[0])}${renderEvidenceOnlyLabel(finding as Parameters<typeof renderEvidenceOnlyLabel>[0])}`
    : "";
  const angleSuffix = finding.angle ? ` _(${sanitizeStructuredInline(finding.angle)})_` : "";
  return `- ${markerPrefix}${summary}${location}${dispositionSuffix}${judgeSuffix}${angleSuffix}`;
}
// An unparseable entry is never dropped: it renders its own
// "could not be interpreted" bullet, distinguishable from a normal finding.
function renderUnparseableBodyLine(finding: Loose): string {
  const sev = sanitizeStructuredCodeSpan(finding.severity) || "none";
  const angleSuffix = finding.angle ? ` _(${sanitizeStructuredInline(finding.angle)})_` : "";
  return `- ⚪ finding could not be interpreted (severity: \`${sev}\`)${angleSuffix}`;
}
const BODY_ONLY_FINDINGS_HEADER = "Body-only findings — no review thread, so carried in full here (plain list, angle in brackets, `file:line` linked to the blob when known):";
// Render a flat list of body-only findings (each already normalized via
// normalizeFlatFindingWithAngle, or flattened via flattenAnglesForBodyList) as
// a plain bulleted list — NEVER a markdown table: this track is
// usually 0-2 findings, and a table's Angles column wraps letter-by-letter at
// GitHub's comment width. Sorted by severityRank ascending (high first);
// ties preserve input order via an explicit index tiebreak rather than
// relying on Array#sort's own stability. Returns [] (nothing rendered) for an
// empty list.
function renderBodyOnlyFindingsList(findings: Loose[], ctx: Loose = {}): string[] {
  if (!Array.isArray(findings) || findings.length === 0) return [];
  const decorated = findings.map((f, index) => ({
    f,
    index,
    rank: f.unparseable ? SEVERITY_ORDER.length : severityRank(f.severity),
  }));
  decorated.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const lines = [BODY_ONLY_FINDINGS_HEADER, ""];
  for (const { f } of decorated) {
    lines.push(f.unparseable ? renderUnparseableBodyLine(f) : renderBodyOnlyFindingLine(f, ctx));
  }
  return lines;
}
// The entry bullets a rewritten body renders for these findings. A posted body that lacks one is stale, for example after a changed judge disposition.
export function renderBodyEntryBullets({ nonLocatable, folded, round }: Loose, { repo, headSha, pr }: Loose): string[] {
  const rows = mergeSameDefectFindings(nonLocatable).map(normalizeMergedBodyOnlyRow).filter(Boolean) as Loose[];
  const lines = [...renderBodyOnlyFindingsList(rows, { repo, headSha }), ...renderVerdictDetailsBlock({ foldedFindings: folded, round, pr }).split("\n")];
  return sanitizeCopilotSummonTokens(lines.join("\n")).split("\n").filter((line: string) => line.startsWith("- "));
}
// The no-ledger shape both renderStructuredFindings and renderAngleVerdictDigest
// render: flatten the per-angle sections into one body-only bulleted
// list (no repo/headSha here — neither exported function takes them, so a
// file:line renders in the same non-linked italic form it always has), then
// the trailing clean-angle roster line. The whole block is bounded by
// MAX_GATE_COMMENT_TEXT_LENGTH and THROWS above it (enforcePostedCommentLimit)
// — consolidate-fanin.mjs's fitsRenderBudget measures fit by actually
// rendering a candidate through this function and catching that throw, not by
// approximating its size.
function renderStructuredFindingsBlock(angles: Loose[]): string {
  const lines = renderBodyOnlyFindingsList(flattenAnglesForBodyList(angles));
  const detailsBlock = renderVerdictDetailsBlock({ cleanRosterLine: renderCleanRosterLine(angles) });
  if (detailsBlock) {
    if (lines.length > 0) lines.push("");
    lines.push(detailsBlock);
  }
  return enforcePostedCommentLimit(lines.join("\n"), MAX_GATE_COMMENT_TEXT_LENGTH, "--findings-json structured findings render");
}
// Exported so consolidate-fanin.mjs can measure whether a candidate
// findingsJson shape actually renders (catching renderStructuredFindingsBlock's
// length-exceeded throw) instead of approximating its rendered size, and so
// existing callers/tests that render the full per-angle breakdown keep this
// name. Both this and renderAngleVerdictDigest render the identical body-only
// list + clean roster — there is no longer a distinct "full" vs
// "reduced" shape.
export function renderStructuredFindings(angles: Loose[]): string {
  return renderStructuredFindingsBlock(angles);
}
// Kept as a separate exported name for existing callers (renderGateReviewCommentBody's
// no-ledger branch) and tests; renders the SAME body-only list + clean roster
// as renderStructuredFindings.
export function renderAngleVerdictDigest(angles: Loose[]): string {
  return renderStructuredFindingsBlock(angles);
}
// The aggregate line for every LOCATABLE finding this round carried:
// a locatable finding's full text lives ENTIRELY on its own inline PR review
// comment (_gate-finding-surface.mjs's renderInlineCommentBody) — this line
// never restates or per-row references it, only the count/severity
// breakdown/touched-angle pointer. `locatableFindings` is the raw ledger
// finding shape (severity, angle, summary, ...), read only for its severity
// and angle — the summary text is deliberately never touched here.
function buildInlineFindingsAggregateLine(locatableFindings: Loose[]): string {
  const counts = new Map<string, number>();
  const angleOrder: string[] = [];
  const seenAngles = new Set<string>();
  for (const f of locatableFindings) {
    const sev = normalizeSeverity(typeof f?.severity === "string" ? f.severity : "");
    counts.set(sev, (counts.get(sev) ?? 0) + 1);
    const angle = typeof f?.angle === "string" ? f.angle.trim() : "";
    if (angle.length > 0 && !seenAngles.has(angle)) {
      seenAngles.add(angle);
      angleOrder.push(angle);
    }
  }
  const breakdown = (SEVERITY_ORDER as string[])
    .filter((sev) => (counts.get(sev) ?? 0) > 0)
    .map((sev) => `${(SEVERITY_EMOJI as Loose)[sev]} ${counts.get(sev)} ${sev}`)
    .join(" · ");
  const angleSuffix = angleOrder.length > 0
    ? ` Angles: ${angleOrder.map((a) => sanitizeStructuredInline(a)).join(", ")}.`
    : "";
  return `**Inline findings:** ${locatableFindings.length} (${breakdown}) — on the diff, see Files changed.${angleSuffix}`;
}
// Build the single-line digest shown on the `**Findings summary:**` line when a
// structured per-angle block is rendered. The marker/parse contract requires this
// line to carry non-empty, single-line content (parseGateReviewCommentFields
// captures only the remainder of this one line), so the structured block below it
// is purely presentational.
//
// `angles[].findings.length` undercounts whenever a fan-in's over-budget
// degradation has collapsed an angle's real findings into one marker finding
// (consolidate-fanin.mjs). When the caller supplies `severityCounts`
// (--findings-severity-counts, the TRUE unbudgeted totals), sum that instead
// so the digest matches the ledger rather than the rendered marker count. A
// marker collapse can only ever UNDERcount, so the total is
// max(countedTotal, angleTotal) — severityCounts may only RAISE the total,
// never lower it below the per-angle breakdown's own count. Only known
// severity keys are summed — an unrecognized/typo'd key must not inflate it.
export function buildStructuredFindingsDigest(angles: AngleSection[], severityCounts: unknown): string {
  // Unparseable findings occupy a finding slot too, so they count toward the
  // per-angle total — the digest must not undercount a round whose tally and
  // rendered breakdown both see the unparseable entries.
  const angleTotal = angles.reduce((sum, a) => sum + a.findings.length + (Array.isArray(a.unparseable) ? a.unparseable.length : 0), 0);
  const countedTotal = severityCounts && typeof severityCounts === "object" && !Array.isArray(severityCounts)
    ? Object.entries(severityCounts).reduce((sum, [key, n]) => {
        // Keys normalize through the legacy alias map so a "defer"-keyed count
        // still sums into the total; unknown/typo'd keys still never inflate it.
        const sev = normalizeSeverity(key);
        return sum + (SEVERITY_ORDER.includes(sev) && Number.isFinite(n) ? n as number : 0);
      }, 0)
    : null;
  const totalFindings = Math.max(countedTotal ?? 0, angleTotal);
  const angleWord = angles.length === 1 ? "angle" : "angles";
  if (totalFindings === 0) {
    return `${angles.length} ${angleWord} reviewed; no findings (see per-angle breakdown below).`;
  }
  const findingWord = totalFindings === 1 ? "finding" : "findings";
  return `${angles.length} ${angleWord} reviewed; ${totalFindings} ${findingWord} (see per-angle breakdown below).`;
}

// ---------------------------------------------------------------------------
// The verdict body
// ---------------------------------------------------------------------------

function renderExecutionModeLine(executionMode: unknown, inlineReason: unknown): string {
  const mode = executionMode ?? DEFAULT_EXECUTION_MODE;
  if (mode === "inline_single_agent") {
    // The light-track source names its target as a type word and a number, with no hash, so the comment id guard stays quiet.
    const reason = typeof inlineReason === "string" ? collapseWhitespace(neutralizeBareIssuePrIds(inlineReason)) : "";
    return reason.length > 0
      ? `**Execution mode:** inline_single_agent — ${reason}`
      : "**Execution mode:** inline_single_agent";
  }
  return `**Execution mode:** ${mode}`;
}
// Size-budget fields: rendered ONLY when a caller supplies `sizeOutcome` (opt-in
// — a caller that never ran the size-budget check keeps the exact body shape
// it has always had). Each field is its own line, matching the existing
// one-field-per-line convention, so parseGateReviewCommentFields's per-line
// label matching (copilot-helpers.mts) round-trips them. The parser still reads
// a `**Size-budget waiver:**` line on an old verdict; this renderer never writes one.
//
// All-or-nothing: `sizeOutcome` alone is not enough. A caller that leaves
// `sizeTouchesT1` missing or ill-typed gets NOTHING
// rendered — never a coerced "not touched" line, which would read back
// downstream as genuine benign evidence and defeat
// resolveSizeBudgetHumanApprovalRequired's (size-budget-merge-gate.mts)
// fail-closed-on-absent-evidence contract. An omitted section round-trips as
// absent (null), which that resolver already treats as "human approval
// required".
function renderSizeBudgetLines({ sizeOutcome, sizeTouchesT1 }: Loose): string[] {
  if (typeof sizeOutcome !== "string" || sizeOutcome.length === 0) {
    return [];
  }
  if (typeof sizeTouchesT1 !== "boolean") {
    return [];
  }
  return [
    `**Size-budget outcome:** ${sizeOutcome}`,
    `**Size-budget T1 slice:** ${sizeTouchesT1 === true ? "touched" : "not touched"}`,
  ];
}
export const JUDGE_SPEC_SOURCES = ["issue", "pr_body", "pr_scope", "none", "unavailable"];
export const JUDGE_UNAVAILABLE_REASONS = ["spec_cannot_decide", "judge_failed"];
const JUDGE_SPEC_LINES: Record<string, string> = {
  issue: "**Judge spec:** linked issue",
  pr_body: "**Judge spec:** PR description",
  pr_scope: "**Judge spec:** PR description scope (no formal acceptance criteria or definition of done; informational)",
  none: "**Judge spec:** none, no usable PR scope, judge not run, every finding shown",
};
const JUDGE_UNAVAILABLE_LINES: Record<string, string> = {
  spec_cannot_decide: "**Judge:** unavailable, the judge could not decide against the PR scope, every finding shown",
  judge_failed: "**Judge:** unavailable, judge failed, every finding shown",
};

// The `**Gate blockers:**` line and the verdict-contradiction error state only
// the count per kind; the item text lives in the visible list below.
export function formatGateBlockerCounts(blockers: Loose[]): string {
  const counts = new Map<string, number>();
  for (const { kind } of blockers) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${count} ${kind}`).join("; ");
}

// Every remaining blocker item, one per line, uncapped. Blockers block clean, so they stay visible.
function renderGateBlockerItemsList(blockers: Loose[]): string {
  return [
    `**Remaining gate blocker items (${blockers.length})**`,
    "",
    ...blockers.map(({ kind, item }) => `- ${kind}: \`${sanitizeCodeSpan(neutralizeBareIssuePrIds(item))}\``),
  ].join("\n");
}

function renderSpecChangeLine({ baselineHeadSha }: Loose): string {
  return `**Spec change:** the spec differs from the first \`draft_gate\` round at head \`${baselineHeadSha}\``;
}
// The posted body with only its Spec change line added, replaced or removed, so a same-head rerun keeps the posted findings. Returns `body` itself when the line already matches.
export function withSpecChangeLine(body: string, specChange: Loose | null | undefined): string {
  const lines = body.split("\n");
  let at = lines.findIndex((line) => line.startsWith("**Verdict:**")) + 1;
  while (/^(\*\*Review verdict:\*\*|closure round:|\*\*Base freshness:\*\*)/.test(lines[at] ?? "")) at += 1;
  const posted = lines[at]?.startsWith("**Spec change:**") ? lines[at]!.trimEnd() : undefined;
  const wanted = specChange ? renderSpecChangeLine(specChange) : undefined;
  if (posted === wanted) return body;
  lines.splice(at, posted ? 1 : 0, ...(wanted ? [wanted] : []));
  return lines.join("\n");
}

// `nonLocatableFindings` (present iff an array — the --findings-ledger/finding-
// surface path) drives the VISIBLE body-only findings list directly, in full:
// a non-locatable finding has no inline carrier, so the body is the only
// place its text lives. `locatableFindings` (the SAME round's inline-carried
// findings) drives only the aggregate `**Inline findings:**`
// count/breakdown/angle-pointer line — never a per-finding row, since that
// finding's full text already lives on its own inline PR review comment.
// `nonLocatableFindings` also drives an invisible fingerprint+disposition
// marker per finding, load-bearing for GATE-EXEC-FINDING-THREADS's
// cross-round suppression/deferral tracking.
// Above this count the review lists each earlier item without its evidence text, so the body stays under the GitHub limit of 65,536 characters.
const MAX_EARLIER_ITEMS_WITH_EVIDENCE = 25;
// The `loggedAt` values the review-ledger and round-started lines can carry.
export const REVIEW_LEDGER_VALUE_RE = /^[0-9T:.+\-Z]+$/;
// Scoped to gate "review" ONLY — deliberately narrower than
// _gate-finding-surface.mjs's own REVIEW_HEADER_RE (draft_gate/
// pre_approval_gate only), so a reader of it can never be mistaken for, or
// mistakenly widen, that gate's own round bookkeeping.
export const REVIEW_GATE_MARKER_RE = /^<!--\s*dev-loops:gate-findings-review\s+review\s+([0-9a-f]{7,64})\s+round=(\d+)\s*-->/m;
const REVIEW_LEDGER_LINE_RE = /^\r?\n<!-- dev-loops:review-ledger ([0-9T:.+\-Z]+) -->(?:\r?\n|$)/;
// The ledger line counts only directly after the header marker, so quoted finding text cannot forge it.
export function readReviewLedgerLine(body: string): { marker: string | undefined; ledger: string | undefined } {
  const header = REVIEW_GATE_MARKER_RE.exec(body);
  return { marker: header?.[1], ledger: header ? REVIEW_LEDGER_LINE_RE.exec(body.slice(header.index + header[0].length))?.[1] : undefined };
}
export function renderGateReviewCommentBody({ gate, headSha, repo, verdict, findingsSummary, nextAction, blockCleanOnFindingSeverities, executionMode, inlineReason, sizeOutcome, sizeTouchesT1, converged, structuredFindings, findingsSeverityCounts, gateEvidenceNote, round, nonLocatableFindings, locatableFindings, foldedFindings, reviewVerdict, gateBlockers, closureFromHead, pr, judgeSpecSource, judgeUnavailableReason, staleBaseNote, judgeSkippedNoFindings, blockedBy, foldRejected = false, priorItems = [], followUpFromHead, ledgerLoggedAt, roundStartedAt, secondModelLine, specChange }: Loose): string {
  const lines = [
    `### Gate review: \`${gate}\``,
  ];
  // The gate-findings-review marker records WHICH round this single surface is,
  // scoped to this gate, so the round cross-check can be computed from review
  // bodies alone. Rendered only for a round that actually carries the finding
  // surface (a `--findings-ledger` round); a bare verdict post keeps the exact
  // body shape it has always had.
  if (Number.isInteger(round)) {
    lines.push(buildReviewHeaderMarker({ gate, headSha, round }));
    // The draft_gate round-reset boundary reads this line at exactly this position.
    if (gate === "draft_gate" && typeof roundStartedAt === "string" && REVIEW_LEDGER_VALUE_RE.test(roundStartedAt)) {
      lines.push(`<!-- dev-loops:round-started ${roundStartedAt} -->`);
    }
    // Names the ledger this review was rendered from; write-gate-context reads it to decide which round was posted.
    if (gate === "review" && typeof ledgerLoggedAt === "string" && REVIEW_LEDGER_VALUE_RE.test(ledgerLoggedAt)) {
      lines.push(`<!-- dev-loops:review-ledger ${ledgerLoggedAt} -->`);
    }
  }
  lines.push(
    "",
    `**Reviewed head SHA:** \`${headSha}\``,
    `**Verdict:** ${verdict}`,
    // GATE-COMMENT-VERDICT-VALUES: a checkpoint composed over a completed
    // ledger records the underlying review verdict and the proven blockers.
    // Neither label matches a parsed field, so the parse contract is unchanged.
    ...(reviewVerdict ? [`**Review verdict:** ${reviewVerdict}`] : []),
    ...(gate === "draft_gate" && normalizeFullHeadSha(closureFromHead ?? "") ? [`closure round: diff from ${normalizeFullHeadSha(closureFromHead)}`] : []),
    ...(staleBaseNote ? [`**Base freshness:** stale; ${staleBaseNote}`] : []),
    ...(specChange ? [renderSpecChangeLine(specChange)] : []),
    ...(Array.isArray(gateBlockers) && gateBlockers.length > 0 ? [`**Gate blockers:** ${formatGateBlockerCounts(gateBlockers)}`] : []),
    ...(verdict === "blocked" && Array.isArray(blockedBy) && blockedBy.length > 0 ? [`**Blocked by:** ${blockedBy.join(", ")}`] : []),
    ...(judgeSpecSource ? [judgeSpecSource === "unavailable" ? JUDGE_UNAVAILABLE_LINES[judgeUnavailableReason]! : JUDGE_SPEC_LINES[judgeSpecSource]!] : []),
    ...(judgeSkippedNoFindings && !judgeSpecSource ? ["**Judge:** skipped, the round has no findings to dispose"] : []),
    ...(secondModelLine ? [secondModelLine] : []),
    ...renderSizeBudgetLines({ sizeOutcome, sizeTouchesT1 }),
    // Rendered only for a validated body-only converged draft_gate post.
    ...(gate === "draft_gate" && verdict === "clean" && converged ? [`**Converged:** fixer \`${converged.fixerCommit}\` delta \`${converged.deltaDigest}\``] : []),
  );
  // Renderer-only lines: only the renderer reads them, so they sit in an HTML comment, one
  // field per line at column 0 so the line-based field parser still reads them.
  const hiddenLines = [renderExecutionModeLine(executionMode, inlineReason)];
  if ((verdict === "findings_present" || verdict === "blocked") && blockCleanOnFindingSeverities && blockCleanOnFindingSeverities.length > 0) {
    const sevs = blockCleanOnFindingSeverities.join(", ");
    hiddenLines.push(`**Blocking severities:** ${sevs} (clean requires no findings matching these severities)`);
  }
  lines.push("<!--", ...hiddenLines.map<string>(hideCommentDelimiters), "-->");
  if (Array.isArray(gateBlockers) && gateBlockers.length > 0) {
    lines.push("", renderGateBlockerItemsList(gateBlockers));
  }
  // When structured per-angle fan-in data is supplied (--findings-json), the
  // `**Findings summary:**` digest is computed from it; otherwise the digest
  // is the caller's free-text findingsSummary, unchanged either way regardless
  // of whether this round also carries a finding surface (pivot — the
  // digest line's own computation never changes; only the block below it does).
  const angles = normalizeStructuredFindings(structuredFindings);
  lines.push(
    "",
    `**Findings summary:** ${angles ? buildStructuredFindingsDigest(angles, findingsSeverityCounts) : findingsSummary}`,
  );
  // ADR 2149: every earlier item of a `review` round with its status; a follow-up round names the head it follows.
  // Every item is listed with its status; items that are not addressed come first.
  const earlierItems: Loose[] = gate === "review" && Array.isArray(priorItems)
    ? [...priorItems].sort((a, b) => Number(a.status === "addressed") - Number(b.status === "addressed"))
    : [];
  if (earlierItems.length > 0 || (gate === "review" && followUpFromHead)) {
    lines.push("", `**Earlier items${followUpFromHead ? ` (follow-up of \`${sanitizeCodeSpan(followUpFromHead)}\`)` : ""}:**`);
    const withEvidence = earlierItems.length <= MAX_EARLIER_ITEMS_WITH_EVIDENCE;
    for (const item of earlierItems) {
      // Neutralize the raw text first, then escapeProse: it keeps balanced code spans, so inert text in a span stays inert.
      // A zero-width space after "@" keeps the republished comment text from mentioning a person again.
      const noMention = (s: string) => s.replace(/@(?=[A-Za-z0-9])/g, "@​");
      const text = escapeProse(noMention(neutralizeBareIssuePrIds(item.summary ?? item.id)));
      lines.push(`- \`${PRIOR_ITEM_STATUS_LABELS[item.status] ?? "not checked"}\` ${text}${withEvidence && item.evidence ? ` (${escapeProse(noMention(neutralizeBareIssuePrIds(String(item.evidence).slice(0, 300))))})` : ""}`);
    }
    if (earlierItems.length === 0) lines.push("- none");
  }
  // Two tracks by locatability, rendered at TOP LEVEL — never through the
  // blockquoted --findings-summary/--findings-file continuation-line path:
  //   - LEDGER path (`nonLocatableFindings` is an array — this round carries
  //     its own finding surface): a locatable finding is carried ENTIRELY by
  //     its own inline PR review comment (renderInlineCommentBody) — the body
  //     states only the aggregate `**Inline findings:**` line, never a
  //     per-finding row. A finding without a thread has no inline carrier, so it
  //     renders in full as a body-only bulleted list item.
  //   - NO-LEDGER path (`structuredFindings` alone): every finding is
  //     body-only, so the SAME body-only list renderer
  //     (renderStructuredFindings/renderAngleVerdictDigest) renders them all,
  //     followed by the clean-angle roster.
  // The clean-angle roster (`**Clean (N):**`) is sourced from `structuredFindings`
  // in BOTH paths — the ledger's own flat findings carry no angle-clean
  // concept of their own.
  // Human mode folds every rejected finding into the collapsed block, also one that is visible by severity.
  if (foldRejected && Array.isArray(nonLocatableFindings)) {
    foldedFindings = [...(foldedFindings ?? []), ...nonLocatableFindings.filter((f) => f?.judgeDisposition === "reject")];
    nonLocatableFindings = nonLocatableFindings.filter((f) => f?.judgeDisposition !== "reject");
  }
  const hasFindingSurface = Array.isArray(nonLocatableFindings);
  if (hasFindingSurface) {
    if (Array.isArray(locatableFindings) && locatableFindings.length > 0) {
      lines.push("", buildInlineFindingsAggregateLine(locatableFindings));
    }
    // Never drop a body-filed finding from the VISIBLE list: every entry gets a
    // suppression marker stamped below, so one that fails normalization (no
    // usable summary) must still render — as an unparseable row — or it
    // is invisible yet marked-suppressed, i.e. silently lost next round. Map
    // rather than filter-Boolean.
    // Same-defect findings (mergeSameDefectFindings) render as one bullet
    // naming every angle; the marker loop below stays per member.
    const bodyOnlyRows = mergeSameDefectFindings(nonLocatableFindings).map(
      (f: Loose) => normalizeMergedBodyOnlyRow(f)
        ?? { unparseable: true, severity: readRawSeverity(f), angle: typeof f?.angle === "string" ? f.angle.trim() : "" },
    );
    if (bodyOnlyRows.length > 0) {
      lines.push("", renderBodyOnlyFindingsList(bodyOnlyRows, { repo, headSha }).join("\n"));
    }
    // The folded findings (GATE-COMMENT-INLINE-SEVERITY-FLOOR) and the clean roster share the
    // body's one Details block, after the body-only list and before the gate-evidence note.
    // renderVerdictDetailsBlock stamps its own invisible marker per folded finding, so the
    // trailing nonLocatableFindings marker loop below (scoped to that array only, which
    // never includes a folded finding) never double-stamps one.
    const detailsBlock = renderVerdictDetailsBlock({
      foldedFindings: foldedFindings ?? [],
      cleanRosterLine: angles ? renderCleanRosterLine(angles) : null,
      round,
      pr,
    });
    if (detailsBlock) lines.push("", detailsBlock);
  } else if (angles) {
    lines.push("", renderStructuredFindings(angles));
  }
  // A round that carries its own finding surface (nonLocatableFindings is an
  // array) stamps one INVISIBLE marker per body-filed finding — never its
  // visible text, which the body-only bulleted list above already carries in
  // full. GATE-EXEC-FINDING-THREADS's cross-round fingerprint suppression
  // (collectSuppressedFingerprints) and disposition=deferred tracking
  // (isFileableDeferral/isDeferredAtRound, follow-up-issue filing) all read
  // this exact marker back off the posted review body; dropping it would
  // silently re-surface the same finding as "new" every round with no
  // durable disposition — a semantics change the display-only regrouping
  // above must not cause.
  if (Array.isArray(nonLocatableFindings)) {
    for (const finding of nonLocatableFindings) {
      lines.push(buildNonLocatableFindingMarker(finding, { round }));
    }
  }
  // The gate-evidence note (e.g. the round-cap / round-exhaustion fallback note)
  // renders as its own labeled line — never spliced with `;` into the findings
  // summary, which would read as double punctuation and make machine-added text
  // indistinguishable from operator prose. Parity: both the structured and
  // free-text findings-summary paths get this same treatment.
  const normalizedGateEvidenceNote = typeof gateEvidenceNote === "string" ? wrapOperatorOwnedPhrases(collapseWhitespace(gateEvidenceNote)) : "";
  if (normalizedGateEvidenceNote.length > 0) {
    lines.push(
      "",
      `**Gate evidence note:** ${enforcePostedCommentLimit(normalizedGateEvidenceNote, MAX_GATE_COMMENT_TEXT_LENGTH, "gate evidence note")}`,
    );
  }
  lines.push(
    "",
    `**Next action:** ${nextAction}`,
  );
  // Neutralize any bare @copilot/`/copilot`* tokens in the rendered body (gate
  // evidence legitimately quotes the anti-summon rule, e.g. from a findings
  // excerpt) so posting this comment can never arm request-copilot-review.mjs's
  // anti-summon guard on a later request.
  return sanitizeCopilotSummonTokens(lines.join("\n"));
}
