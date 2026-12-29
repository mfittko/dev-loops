/**
 * Registry of operator-owned comment lines (OPERATOR-OWNED-LINE). The operator
 * and the agents share one GitHub credential, so every reader trusts a line it
 * finds as an operator line. The write side is the only place the boundary
 * holds: every sanctioned comment writer refuses these lines through
 * guardCommentBodyNoIssuePrIds. Adding a line is one new entry.
 *
 * Each `matches` refuses at least every text its reader accepts.
 * `standingAuthorization` says whether `--standing-authorization` clears the entry.
 * Pure; no I/O.
 */
import { hasOperatorDispositionMarker, operatorMarkerWrapPattern } from "./copilot-body-disposition-marker.mts";
import { stripNonAssertionMarkdown } from "./non-assertion-markdown.mts";

const APPROVE_MERGE_LINE_RE = /^[ \t>*-]*approve\s+merge(?:\s|$)/imu;
const APPROVE_LIGHT_TRACK_LINE_RE = /^[ \t>*-]*approve\s+light-track(?:\s|$)/imu;
// No `u` flag: the flags match the reader's, so U+017F and U+212A stay non-word for `\b`.
const APPROVE_RELEASE_RE = /\bapprove\s+release\s+(?:gh-wire\s+)?v?\d/i;
const WAIVER_LINE_RE = /^\s*adr-tripwire:allow(?:\s|$)/mu;

const refusal = (label: string, tail: string) => `OPERATOR-OWNED-LINE: refusing a comment with ${label}. ${tail} The human posts the line.`;

export const OPERATOR_OWNED_LINES = Object.freeze([
  Object.freeze({
    id: "approve-merge",
    label: "a line that opens with `approve merge`",
    matches: (body: string) => APPROVE_MERGE_LINE_RE.test(body),
    standingAuthorization: false,
    refusal: refusal("a line that opens with `approve merge`", "That line is the operator's per-merge approval. No agent writes it and no flag overrides this."),
  }),
  Object.freeze({
    id: "approve-light-track",
    label: "a line that opens with `approve light-track`",
    matches: (body: string) => APPROVE_LIGHT_TRACK_LINE_RE.test(body),
    standingAuthorization: false,
    refusal: refusal("a line that opens with `approve light-track`", "That line is the operator's light-track grant, which the ask-dialog hook posts. No agent writes it and no flag overrides this."),
  }),
  Object.freeze({
    id: "approve-release",
    label: "`approve release v<version>`",
    matches: (body: string) => APPROVE_RELEASE_RE.test(stripNonAssertionMarkdown(body)),
    standingAuthorization: false,
    refusal: refusal("`approve release v<version>`", "That phrase, also as `approve release gh-wire v<version>`, is the operator's stable-release approval. No agent writes it and no flag overrides this."),
  }),
  Object.freeze({
    id: "adr-tripwire-allow",
    label: "an `adr-tripwire:allow` line",
    matches: (body: string) => WAIVER_LINE_RE.test(body),
    standingAuthorization: false,
    refusal: refusal("an `adr-tripwire:allow` line", "That line is the ADR tripwire waiver. Only the operator writes it, by editing the PR body in the GitHub UI. Add a decision record instead. No flag overrides this."),
  }),
  Object.freeze({
    id: "copilot-body-disposition-operator",
    label: "a Copilot body-disposition `operator` marker",
    matches: hasOperatorDispositionMarker,
    standingAuthorization: true,
    refusal: refusal("a Copilot body-disposition `operator` marker", "Subagents never post it. The orchestrator asks the operator the Copilot disposition question, and the ask hook posts it from an exact `Yes`. The orchestrator posts it itself only through a comment wrapper with `--standing-authorization` that asserts a recorded standing operator authorization."),
  }),
]);

/** Refusal text of the first matching entry the flag does not clear, else null. */
export function findOperatorOwnedLineRefusal(body: unknown, { standingAuthorization = false } = {}) {
  if (typeof body !== "string") return null;
  for (const entry of OPERATOR_OWNED_LINES) {
    if (standingAuthorization === true && entry.standingAuthorization) continue;
    if (entry.matches(body)) return entry.refusal;
  }
  return null;
}

// Gate surfaces (verdict review, finding comments, findings comment, deferred
// summary, close/reject replies) render reviewer, judge and Copilot free text.
// Per the operator decision of 2026-11-08 (ADR 0258) those writers wrap every
// bare operator-owned phrase in a code span instead of refusing the round. The
// readers strip code spans, so a wrapped phrase asserts nothing, and a wrapped
// line-start phrase no longer opens its line. The guard stays strict and every
// non-gate writer keeps refusing. Each registry entry has a pattern, and
// approve-release has a second one for a bare `release v<digit>` or
// `release gh-wire v<digit>` run. The marker pattern also accepts the entity-encoded delimiters the renderers emit.
const WRAP_RES = Object.freeze([
  /approve\s+merge/gi,
  /approve\s+light-track/gi,
  /approve\s+release/gi,
  // A bare version mention: `approve `x` release v1` asserts once the reader strips the span between.
  /\brelease\s+(?:gh-wire\s+)?v\d(?:[\w.-]*\w)?/gi,
  /adr-tripwire:allow/gi,
  operatorMarkerWrapPattern(),
]);

/** `text` with every operator-owned phrase wrapped in a code span (whitespace inside it collapsed to one line). */
export function wrapOperatorOwnedPhrases(text: unknown) {
  let out = String(text);
  for (const re of WRAP_RES) out = out.replace(re, (match) => `\`${match.replace(/\s+/g, " ")}\``);
  return out;
}
