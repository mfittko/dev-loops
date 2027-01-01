/**
 * Shared helpers for `adr-tripwire:allow` PR-body waiver lines
 * (ADR-TRIPWIRE-STANDING-WAIVER, line-ownership rules only). Pure; no I/O.
 *
 * No agent hand-writes a waiver line. edit-pr.mjs and create-pr.mjs refuse a
 * body whose set of marker lines differs from the PR's current set. The
 * operator writes the line in the GitHub UI.
 */

export const WAIVER_MARKER = "adr-tripwire:allow";

const MARKER_LINE_RE = /^\s*adr-tripwire:allow(?:\s|$)/u;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;

/** The text when it is a real calendar day written YYYY-MM-DD (rejects 2026-02-30), else null. */
export function strictIsoDay(text: unknown) {
  if (typeof text !== "string" || !DAY_RE.test(text)) return null;
  const ms = Date.parse(`${text}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== text ? null : text;
}

/** Every body line carrying the waiver marker, trimmed, in order. */
export function extractWaiverLines(body: unknown) {
  if (typeof body !== "string" || body.length === 0) return [];
  return body.split("\n").map((l) => l.trim()).filter((l) => MARKER_LINE_RE.test(l));
}

const canonicalSet = (lines: string[]) => JSON.stringify([...lines].sort());

/**
 * Refusal text when `nextBody` changes the set of marker lines relative to
 * `currentBody` (add, change or remove); null when the sets are equal.
 * For create, pass currentBody "" so any marker line is a change.
 */
export function waiverLineChangeRefusal({ currentBody, nextBody, action }: { currentBody: unknown; nextBody: unknown; action: string }) {
  const before = extractWaiverLines(currentBody);
  const after = extractWaiverLines(nextBody);
  if (canonicalSet(before) === canonicalSet(after)) return null;
  return (
    `ADR-TRIPWIRE-STANDING-WAIVER: refusing to ${action} a PR body that adds, changes or removes an \`${WAIVER_MARKER}\` line. ` +
    "No agent hand-writes a waiver marker. Add a decision record instead. " +
    "An operator who writes a waiver by hand does so in the GitHub UI."
  );
}
