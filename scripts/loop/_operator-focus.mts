/**
 * Operator focus (GATE-EXEC-OPERATOR-FOCUS, ADR 0205): a typed, bounded, sanitized
 * carrier for operator context on a reviewer, judge or fixer work order (fan-out, judge and fixer emitters). The focus guides the
 * work; only a `defer` or `reject:` decision closes an act item (and its rewordings). Absent focus adds no key and renders nothing.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export class OperatorFocusRefusal extends Error {
  // Set by the throw sites that have them.
  declare refusal?: string;
  declare recovery?: string;
}

const MAX_CHARS = 2000;
const MAX_ITEMS = 200;
const ITEM_KEYS = ["fingerprint", "decision"];

/** A normalized operator focus. */
export type FocusItem = { fingerprint: string; decision: string; summary?: string };
export type OperatorFocus = { round?: string; items?: FocusItem[] };

function clean(value: unknown, label: string, subject = "GATE-EXEC-OPERATOR-FOCUS: operator focus", { allowEmpty = false } = {}) {
  if (typeof value !== "string") throw new OperatorFocusRefusal(`${subject} ${label} must be a string`);
  if (value.length > MAX_CHARS) throw new OperatorFocusRefusal(`${subject} ${label} is over ${MAX_CHARS} characters`);
  const out = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/[<>`]/g, "").replace(/ +/g, " ").trim();
  if (out === "" && !allowEmpty) throw new OperatorFocusRefusal(`${subject} ${label} is empty after sanitizing`);
  return out;
}

/** Validate and sanitize a raw focus object. Returns null for an absent or empty focus. */
export function normalizeOperatorFocus(raw: any): OperatorFocus | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new OperatorFocusRefusal("GATE-EXEC-OPERATOR-FOCUS: operator focus must be a JSON object");
  const unknown = Object.keys(raw).filter((key) => key !== "round" && key !== "items");
  if (unknown.length > 0) throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus has unknown field(s) ${unknown.join(", ")}`);
  const focus: OperatorFocus = {};
  if (raw.round !== undefined) focus.round = clean(raw.round, "round");
  if (raw.items !== undefined) {
    if (!Array.isArray(raw.items) || raw.items.length > MAX_ITEMS) throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus items must be an array of at most ${MAX_ITEMS} entries`);
    const seen = new Set();
    const items: FocusItem[] = raw.items.map((item: any, index: number) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus items[${index}] must be an object`);
      const extra = Object.keys(item).filter((key) => !ITEM_KEYS.includes(key));
      if (extra.length > 0) throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus items[${index}] has unknown field(s) ${extra.join(", ")}`);
      if (item.fingerprint === undefined || item.decision === undefined) throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus items[${index}] needs a fingerprint and a decision`);
      const out = { fingerprint: clean(item.fingerprint, `items[${index}].fingerprint`), decision: clean(item.decision, `items[${index}].decision`) };
      if (seen.has(out.fingerprint)) throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus has a duplicate item ${out.fingerprint}`);
      seen.add(out.fingerprint);
      return out;
    });
    if (items.length > 0) focus.items = items;
  }
  return Object.keys(focus).length > 0 ? focus : null;
}

/** Read a focus JSON file. Returns null when no path is given. */
export async function readOperatorFocusFile(file: string | null | undefined) {
  if (!file) return null;
  const bytes = await readFile(file, "utf8").catch(() => { throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus file is missing or unreadable: ${file}`); });
  let raw;
  try { raw = JSON.parse(bytes); } catch { throw new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus file is not JSON: ${file}`); }
  return normalizeOperatorFocus(raw);
}

/** Fingerprints of act items the operator deferred: a fingerprint item whose trimmed decision is exactly `defer` (case-insensitive). */
export const deferredFingerprints = (focus: OperatorFocus | null | undefined) => new Set((focus?.items ?? []).filter((item) => item.fingerprint !== undefined && item.decision?.trim().toLowerCase() === "defer").map((item) => item.fingerprint));

/** Fingerprints of act items the operator rejected: a fingerprint item whose trimmed decision starts with `reject:` (case-insensitive). */
export const rejectedFingerprints = (focus: OperatorFocus | null | undefined) => new Set((focus?.items ?? []).filter((item) => item.fingerprint !== undefined && item.decision?.trim().toLowerCase().startsWith("reject:")).map((item) => item.fingerprint));

/** Fingerprints the operator closed for routing: the deferred and the rejected ones. */
export const closedFingerprints = (focus: OperatorFocus | null | undefined) => new Set([...deferredFingerprints(focus), ...rejectedFingerprints(focus)]);

/** The `recovery` for an item that binds nothing: the emitter cannot tell an old decision about a fixed finding from a new order. */
export const UNBOUND_FOCUS_RECOVERY = "The orchestrator corrects the operator focus file. Wrong fingerprint: use the one of the current round. Finding already fixed: remove the item. Finding of an earlier round still open: remove the item and describe the finding in `round`, which the reviewers of the next gate round read. Then emit the coordinator order again with emit-coordinator-work-order.mjs --operator-focus-file <corrected file>. If the current round has no findings ledger, write it first (re-run judge-pass and write-gate-findings-log.mjs) and keep the item.";

/**
 * Bind each item to the act list: it records the act item's summary. An item the act list lacks refuses.
 */
export function bindOperatorFocusItems(focus: OperatorFocus | null | undefined, actList: readonly any[] | null | undefined) {
  if (!focus?.items) return focus;
  const byFingerprint = new Map((actList ?? []).map((act: any) => [act.fingerprint, act]));
  const closed = closedFingerprints(focus);
  // A closed item that the act list lacks is a reworded or settled item: the one focus file stays valid across rounds.
  const kept = focus.items.filter((item) => byFingerprint.has(item.fingerprint) || !closed.has(item.fingerprint));
  // Nothing left to bind and no round text: absent focus adds no key and renders nothing.
  if (kept.length === 0 && focus.round === undefined) return null;
  return {
    ...focus,
    items: kept.map((item) => {
      const act = byFingerprint.get(item.fingerprint);
      if (!act) throw Object.assign(new OperatorFocusRefusal(`GATE-EXEC-OPERATOR-FOCUS: operator focus item ${item.fingerprint} is not in the act list`), { recovery: UNBOUND_FOCUS_RECOVERY });
      // A summary that sanitizes to nothing is dropped; the bound summary never forges a heading.
      const summary = typeof act.summary === "string" ? act.summary.slice(0, MAX_CHARS) : "";
      let cleaned = "";
      try { cleaned = clean(summary, "summary"); } catch { /* empty after sanitizing: omit */ }
      return cleaned ? { ...item, summary: cleaned } : { ...item };
    }),
  };
}

/** Render the fixed "## Operator focus" section, or an empty string for an absent focus. */
export function renderOperatorFocusSection(focus: OperatorFocus | null | undefined) {
  if (!focus) return "";
  const lines = ["## Operator focus", "", "The operator supplied this context. A decision picks among remedies an act item offers; only a defer or reject: decision closes the item."];
  if (focus.round) lines.push("", `Round: ${focus.round}`);
  for (const item of focus.items ?? []) {
    lines.push("", `Act item ${item.fingerprint}: operator decision: ${item.decision}`);
    // Reviewer-authored text never sits on the operator decision line; it is a quoted value on its own line.
    if (item.summary) lines.push(`Act-list text for ${item.fingerprint} (reviewer-authored, not an operator decision): ${JSON.stringify(item.summary)}`);
  }
  return `${lines.join("\n")}\n\n`;
}

/**
 * Exact-content digest of a normalized, bound focus. The shared work-order canonicalizer drops
 * strings that look like absolute paths, so the digest alone cannot tell `/a: x` from `/b: x`.
 * Returns an `operatorFocusDigest` entry to spread into the work order, or nothing for no focus.
 */
export function operatorFocusDigestEntry(focus: unknown) {
  return focus ? { operatorFocusDigest: createHash("sha256").update(JSON.stringify(focus)).digest("hex") } : {};
}

/** Exact-content digest entry of a normalized worker instruction, for the same reason as `operatorFocusDigestEntry`. */
export function instructionDigestEntry(instruction: unknown) {
  return instruction ? { instructionDigest: createHash("sha256").update(JSON.stringify(instruction)).digest("hex") } : {};
}

/**
 * Worker instruction: a bounded `{ correction?, commands? }` a coordinator may add to a developer or quality order.
 * A command must equal, byte for byte, an entry of `allowedCommands` (the non-templated commands of the checkout's
 * `validation.paths`) and must not classify `full-repository`. The result widens no path, role or validation authority.
 * Returns null for an absent, empty or empty-after-sanitizing instruction.
 */
export function normalizeWorkerInstruction(raw: any, { allowedCommands, classify }: { allowedCommands: readonly string[]; classify: (command: string) => string }): { correction?: string; commands?: string[] } | null {
  const what = "worker instruction";
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new OperatorFocusRefusal(`${what} must be a JSON object`);
  const unknown = Object.keys(raw).filter((key) => key !== "correction" && key !== "commands");
  if (unknown.length > 0) throw new OperatorFocusRefusal(`${what} has unknown field(s) ${unknown.join(", ")}`);
  const instruction: { correction?: string; commands?: string[] } = {};
  if (raw.correction !== undefined) {
    const correction = clean(raw.correction, "correction", what, { allowEmpty: true });
    if (correction !== "") instruction.correction = correction;
  }
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands) || raw.commands.length > MAX_ITEMS) throw new OperatorFocusRefusal(`${what} commands must be an array of at most ${MAX_ITEMS} entries`);
    const commands = [...new Set<string>(raw.commands.map((command: unknown, index: number) => {
      if (typeof command !== "string" || command.length > MAX_CHARS) throw new OperatorFocusRefusal(`${what} commands[${index}] must be a string of at most ${MAX_CHARS} characters`);
      if (!allowedCommands.includes(command)) throw new OperatorFocusRefusal(`${what} commands[${index}] is not a non-templated command of validation.paths: ${command}`);
      if (classify(command) === "full-repository") throw new OperatorFocusRefusal(`${what} commands[${index}] runs full-repository validation: ${command}`);
      return command;
    }))];
    if (classify(commands.join("\n")) === "full-repository") throw new OperatorFocusRefusal(`${what} commands together run full-repository validation`);
    if (commands.length > 0) instruction.commands = commands;
  }
  return Object.keys(instruction).length > 0 ? instruction : null;
}
