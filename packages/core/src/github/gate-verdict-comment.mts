/**
 * The grammar of the gate comment. Pure functions with no filesystem or network dependencies.
 */

import { BLOCKED_BY_VALUES, GATE_REVIEW_VERDICT_SET } from "../loop/policy-constants.mts";
import { EXECUTION_MODES, GATE_NAMES, LIFECYCLE_GATES, isLifecycleGate } from "../loop/gates.mts";
import { trimmedOrNull } from "../loop/normalize.mts";
import { normalizeTimestamp } from "./copilot-helpers.mts";

const GATE_REVIEW_NAMES = new Set<string>(LIFECYCLE_GATES);
// `review` is a RECOGNIZED gate header that carries no draft/pre-approval
// evidence by design. Recognizing it lets
// parseGateReviewCommentFields return null on a `review` header instead of
// treating it as an unidentified body.
const NON_EVIDENCE_GATE_NAMES = new Set<string>(GATE_NAMES.filter((gate) => !isLifecycleGate(gate)));
const RECOGNIZED_GATE_NAMES = new Set<string>(GATE_NAMES);
const GATE_EXECUTION_MODES = new Set<string>(EXECUTION_MODES);
// Size-budget outcome vocabulary; mirrors size-budget.mts's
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
