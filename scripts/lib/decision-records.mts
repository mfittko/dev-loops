/** Readers of the decision records and the rule registry of a repository. */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { extractSection } from "@dev-loops/core/loop/markdown-sections";
import { normalizeRuleEntry } from "./rule-text.mts";
import { firstMeaningfulLine, isAcceptedOrSuperseded, splitStatus } from "./decision-record-status.mts";

const RECORD_FILE_RE = /^(\d{4,})-[a-z0-9-]+\.md$/;
const BODY_ADR_RE = /\bADR[\s-]+(\d{4,})\b|docs\/decisions\/(\d{4,})-[\w-]*\.md/g;
// Status sections also hold dates and issue numbers, so adrNumbersIn keeps only indexed record numbers.
const STATUS_ADR_RE = /\b(\d{4,})\b/g;

/** One indexed decision record. `status` and `contextOpener` are dropped after the edges are read. */
export interface DecisionRecord {
  id: string;
  file: string;
  state: string;
  statusLine: string;
  supersededBy: string | null;
  amends: Set<string>;
  amendedBy: Set<string>;
  status?: string;
  contextOpener?: string;
  text: string;
}

export type DecisionRecords = Map<string, DecisionRecord>;

export function isMissing(error: unknown) {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function loadKnownRuleIds(repoRoot: string): Promise<{ ids: Set<string>; skipped?: string }> {
  const file = path.join(repoRoot, "skills", "docs", "required-rules.json");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    // cast: a caller reads `ids` only without `skipped`.
    if (isMissing(error)) return { skipped: `no registry at ${file}` } as { skipped: string; ids: Set<string> };
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw Object.assign(new Error(`Malformed JSON in ${file}`, { cause: error }), { exitCode: 2 });
  }
  const malformed = () => Object.assign(new Error(`Malformed registry in ${file}: requiredRules must be an array of rule entries`), { exitCode: 2 });
  if (!Array.isArray(parsed?.requiredRules) || !Array.isArray(parsed.optOutRules ?? [])) throw malformed();
  const entries = [...parsed.requiredRules, ...(parsed.optOutRules ?? [])].map(normalizeRuleEntry);
  if (entries.some((entry) => entry.invalid)) throw malformed();
  // cast: an entry without an id is invalid and was refused above.
  return { ids: new Set(entries.map((entry) => entry.id as string)) };
}

function statusSentences(statusText: string) {
  const flat = statusText
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "]")
    // Drop only "(which itself amended ...)" asides; an "(Amended by M)" annotation still creates an edge.
    .replace(/\((?:which|that)\s+(?:itself\s+)?amended\b[^()]*\)/gi, " ")
    .replace(/\s+/g, " ");
  return flat.split(/(?<=[.!?])\s+/);
}

// The clause that names the targets ends at the first colon or semicolon, or at "does not amend".
function clauseAfter(sentence: string, index: number) {
  return sentence.slice(index).split(/[:;]|\bdoes not amend\b/i)[0];
}

function adrNumbersIn(text: string, records: DecisionRecords) {
  return [...text.matchAll(STATUS_ADR_RE)].map((match) => match[1]).filter((id) => records.has(id));
}

/**
 * Index docs/decisions/*.md by record number (four or more digits). Amendment edges come from
 * the Status section and an Amends sentence that opens the Context section: "M amends N" or
 * "Amends: N" in M, or "Amended by M" in N.
 * Returns null when the directory is missing.
 */
export async function indexDecisionRecords(decisionsDir: string) {
  let names;
  try {
    names = await readdir(decisionsDir);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const records: DecisionRecords = new Map();
  for (const name of names.sort()) {
    const match = RECORD_FILE_RE.exec(name);
    if (!match || match[1] === "0000") continue;
    const file = path.join(decisionsDir, name);
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      throw Object.assign(new Error(`Cannot read decision record ${file}: ${(error as Error).message}`, { cause: error }), { exitCode: 2 });
    }
    const { status, rest } = splitStatus(text);
    const root = firstMeaningfulLine(status);
    const state = /^Proposed\b/.test(root) ? "proposed" : /^Superseded by\b/.test(root) ? "superseded" : isAcceptedOrSuperseded(status) ? "accepted" : "unknown";
    // An Amends sentence may also open the Context section, so it joins the sentences the edge scan reads.
    const contextOpener = /^Amends\b[^\n]*/.exec(extractSection(rest, "Context") ?? "")?.[0] ?? "";
    records.set(match[1], { id: match[1], file: name, state, statusLine: root, supersededBy: null, amends: new Set(), amendedBy: new Set(), status, contextOpener, text });
  }
  const addEdge = (amender: string, target: string) => {
    const from = records.get(amender);
    const to = records.get(target);
    if (amender === target || !from || !to) return;
    from.amends.add(target);
    to.amendedBy.add(amender);
  };
  for (const record of records.values()) {
    if (record.state === "superseded") record.supersededBy = adrNumbersIn(statusSentences(record.statusLine).join(" "), records)[0] ?? null;
    // cast: both are set on each record and are deleted only after this read.
    for (const sentence of [...statusSentences(record.status as string), ...statusSentences(record.contextOpener as string).slice(0, 1)]) {
      if (/\bamends no\b/i.test(sentence)) continue;
      const amends = /\b(?:partially\s+)?amends\b/i.exec(sentence);
      if (amends) {
        // "Amends: NNNN" names its target after the colon the clause scan would otherwise stop at.
        const colon = /^(?:partially\s+)?amends\s*:/i.exec(sentence.slice(amends.index));
        let targets = adrNumbersIn(clauseAfter(sentence, amends.index + (colon ? colon[0].length : 0)), records);
        // "ADR N (amends its ...)" names the target before the verb.
        if (targets.length === 0 && /^amends\s+(?:its|their)\b/i.test(sentence.slice(amends.index))) targets = adrNumbersIn(sentence.slice(0, amends.index), records);
        for (const target of targets) addEdge(record.id, target);
      }
      const amendedBy = /\bamended by\b/i.exec(sentence);
      if (amendedBy) {
        for (const amender of adrNumbersIn(clauseAfter(sentence, amendedBy.index), records)) addEdge(amender, record.id);
      }
    }
    delete record.status;
    delete record.contextOpener;
  }
  return records;
}

/**
 * The record numbers a body cites, in any of the accepted citation forms. One
 * reader for every consumer: `BODY_ADR_RE` is global/stateful, so it is never
 * shared as a regex.
 */
export function citedAdrNumbers(body: string) {
  return new Set([...body.matchAll(BODY_ADR_RE)].map((match) => match[1] ?? match[2]));
}

/** Amenders in force: later-numbered than the amended record and accepted. */
export function inForceAmenders(id: string, record: DecisionRecord, records: DecisionRecords) {
  return [...record.amendedBy].filter((amender) => Number(amender) > Number(id) && records.get(amender)?.state === "accepted");
}
