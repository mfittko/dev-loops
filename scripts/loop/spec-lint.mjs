#!/usr/bin/env node
/**
 * spec-lint (GRILL-SPEC-LINT)
 *
 * Offline lint of an issue body against the rule registry and the decision
 * records. It reads only local files and makes no GitHub call. Semantic
 * contradiction between an AC row and a rule or ADR stays with the grill and
 * the spec-authority judge.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { extractSection, stripFencedCode } from "@dev-loops/core/loop/markdown-sections";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { detectAcDodMatrix } from "@dev-loops/core/loop/issue-refinement-artifact";
import { pathsMissingFromMatrix } from "../github/waive-adr-tripwire.mjs";
import { resolveSizeBounds } from "./check-size-budget.mjs";
import { CONTRACT_DOC_RE } from "./check-adr-tripwire.mjs";
import {
  FORWARD_RULE_REFERENCES,
  NON_RULE_TOKENS,
  RULE_ID_CITATION_RE,
  RULE_ID_SHAPE_RE,
  ruleOwnerIndex,
  normalizeRuleEntry,
} from "../docs/validate-rule-ownership.mjs";
import { firstMeaningfulLine, isAcceptedOrSuperseded, splitStatus } from "../docs/validate-decision-records.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";

const USAGE = `Usage: dev-loops loop spec-lint --body-file <path> [--repo-root <path>]

Lint an issue body against skills/docs/required-rules.json, docs/decisions and the .devloops size bounds.

  --body-file <path>   File that holds the issue body (required)
  --repo-root <path>   Repository root to lint against (default: cwd)

Output (stdout, JSON):
  { "ok": true, "findings": [{ "kind", "id", "detail" }],
    "checks": { "sizeForecast": { "status": "ran", "band": { "minLoc", "softLoc", "waiverLoc", "absoluteHardLoc" } },
                "rules": { "status": "ran" } | { "status": "skipped", "reason" },
                "adrs":  { "status": "ran" } | { "status": "skipped", "reason" } } }

Finding kinds: unknown_rule_id, unknown_adr, adr_not_accepted, adr_superseded, adr_amended,
size_forecast_missing, size_forecast_malformed, size_forecast_split_required (PLAN-SIZE-BAND, where wloc uses the
check-size-budget formula: added code + deletionDiscount * removed code + testDiscount * test; one
"- forecast: slice=<id> wloc=<n> files=<path>,<path>" line per slice under "## Size forecast";
a line at or above the resolved default-tier waiverLoc must be split, not disposed;
a list item that starts with the word "forecast" or contains "wloc=" and does not parse is
size_forecast_malformed, also not disposable; non-list lines are never claimed),
size_band_above_soft_loc (softLoc < wloc < waiverLoc; split assessment required in the results comment) and
size_band_below_min_loc (wloc < minLoc; merge assessment required in the results comment), both informational and disposable there;
"checks.sizeForecast.band" is the resolved planning band,
simplest_design_missing (DESIGN-SIMPLEST-FIRST; a body with a "## Size forecast" section and no "## Simplest design" section),
contract_doc_not_in_matrix (a contract doc in a forecast files= list that no row of a valid AC / DoD matrix names in backticks, or a contract doc owning a rule ID cited in a matrix row and named by no row; a body without a valid matrix is not flagged),
state_recovery_rows_missing (REFINE-STATE-RECOVERY-ROWS; a criterion adding persistent state or a fail-closed refusal with no crash, same-head rebuild, replacement or named recovery row),
merge_condition_row (a matrix row that holds "operator's size approval" or "gate evidence at the final head"; the id is the 1-based row number; move the condition to the "Merge conditions, outside the checklist:" line after the matrix),
adr_required_read (an accepted record, uncited by the body, whose text names a forecast files= path (matched as a repo-relative literal string) or a registered rule ID cited in a valid AC / DoD matrix row (matched as a registered ID); a superseded record resolves to its superseder and an amended one to its in-force amenders; the id is the record number and detail holds the record file and the matched names; cite the record or dispose it in the results comment as "ADR NNNN" with the reason).
ADR citation forms: "ADR NNNN", "ADR-<digits>" and docs/decisions/NNNN-*.md links.

${JQ_OUTPUT_USAGE}

Exit codes: 0 lint completed (with or without findings); 1 usage error;
2 malformed required-rules.json, a .devloops config error, another runtime error, or an invalid --jq filter.`;

const RECORD_FILE_RE = /^(\d{4,})-[a-z0-9-]+\.md$/;
const BODY_ADR_RE = /\bADR[\s-]+(\d{4,})\b|docs\/decisions\/(\d{4,})-[\w-]*\.md/g;
// Status sections also hold dates and issue numbers, so adrNumbersIn keeps only indexed record numbers.
const STATUS_ADR_RE = /\b(\d{4,})\b/g;

function isMissing(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

export async function loadKnownRuleIds(repoRoot) {
  const file = path.join(repoRoot, "skills", "docs", "required-rules.json");
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return { skipped: `no registry at ${file}` };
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
  return { ids: new Set(entries.map((entry) => entry.id)) };
}

export function lintRuleIds(body, knownIds) {
  const seen = new Set();
  const findings = [];
  for (const [token] of stripFencedCode(body).matchAll(RULE_ID_CITATION_RE)) {
    // A registered token is known. An unregistered one reports the rule-shaped matches inside it (GLM-5 and STEP-1 hold none; FOO-BAR-BAZ-2 holds FOO-BAR-BAZ).
    if (knownIds.has(token)) continue;
    for (const [id] of token.matchAll(RULE_ID_SHAPE_RE)) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (knownIds.has(id) || NON_RULE_TOKENS.has(id) || FORWARD_RULE_REFERENCES.has(id) || /^ADR-\d+$/.test(id)) continue;
      findings.push({ kind: "unknown_rule_id", id, detail: { reason: "not in requiredRules or optOutRules of skills/docs/required-rules.json" } });
    }
  }
  return findings;
}

function statusSentences(statusText) {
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
function clauseAfter(sentence, index) {
  return sentence.slice(index).split(/[:;]|\bdoes not amend\b/i)[0];
}

function adrNumbersIn(text, records) {
  return [...text.matchAll(STATUS_ADR_RE)].map((match) => match[1]).filter((id) => records.has(id));
}

/**
 * Index docs/decisions/*.md by record number (four or more digits). Amendment edges come from
 * the Status section and an Amends sentence that opens the Context section: "M amends N" or
 * "Amends: N" in M, or "Amended by M" in N.
 * Returns null when the directory is missing.
 */
export async function indexDecisionRecords(decisionsDir) {
  let names;
  try {
    names = await readdir(decisionsDir);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const records = new Map();
  for (const name of names.sort()) {
    const match = RECORD_FILE_RE.exec(name);
    if (!match || match[1] === "0000") continue;
    const file = path.join(decisionsDir, name);
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      throw Object.assign(new Error(`Cannot read decision record ${file}: ${error.message}`, { cause: error }), { exitCode: 2 });
    }
    const { status, rest } = splitStatus(text);
    const root = firstMeaningfulLine(status);
    const state = /^Proposed\b/.test(root) ? "proposed" : /^Superseded by\b/.test(root) ? "superseded" : isAcceptedOrSuperseded(status) ? "accepted" : "unknown";
    // An Amends sentence may also open the Context section, so it joins the sentences the edge scan reads.
    const contextOpener = /^Amends\b[^\n]*/.exec(extractSection(rest, "Context") ?? "")?.[0] ?? "";
    records.set(match[1], { id: match[1], file: name, state, statusLine: root, supersededBy: null, amends: new Set(), amendedBy: new Set(), status, contextOpener, text });
  }
  const addEdge = (amender, target) => {
    if (amender === target || !records.has(amender) || !records.has(target)) return;
    records.get(amender).amends.add(target);
    records.get(target).amendedBy.add(amender);
  };
  for (const record of records.values()) {
    if (record.state === "superseded") record.supersededBy = adrNumbersIn(statusSentences(record.statusLine).join(" "), records)[0] ?? null;
    for (const sentence of [...statusSentences(record.status), ...statusSentences(record.contextOpener).slice(0, 1)]) {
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
export function citedAdrNumbers(body) {
  return new Set([...body.matchAll(BODY_ADR_RE)].map((match) => match[1] ?? match[2]));
}

/** Amenders in force: later-numbered than the amended record and accepted. */
export function inForceAmenders(id, record, records) {
  return [...record.amendedBy].filter((amender) => Number(amender) > Number(id) && records.get(amender).state === "accepted");
}

export function lintAdrCitations(body, records) {
  const cited = citedAdrNumbers(body);
  const findings = [];
  for (const id of cited) {
    const record = records.get(id);
    if (!record) {
      findings.push({ kind: "unknown_adr", id, detail: { reason: `no docs/decisions/${id}-*.md record` } });
      continue;
    }
    if (record.state === "proposed") {
      findings.push({ kind: "adr_not_accepted", id, detail: { status: record.statusLine, file: record.file } });
    }
    if (record.state === "superseded") {
      findings.push({ kind: "adr_superseded", id, detail: { supersededBy: record.supersededBy, status: record.statusLine } });
    }
    const amenders = inForceAmenders(id, record, records)
      .sort((a, b) => Number(a) - Number(b))
      .map((amender) => ({ id: amender, file: records.get(amender).file, amenderCited: cited.has(amender) }))
      .filter((amender) => !amender.amenderCited);
    if (amenders.length > 0) findings.push({ kind: "adr_amended", id, detail: { amenders } });
  }
  return findings;
}

const FORECAST_LINE_RE = /^\s*-\s+forecast:\s+slice=(\S+)\s+wloc=(\d+)\s+files=(\S+)\s*$/;

// The accepted record a mention of `id` resolves to: a superseded record goes to its superseder, an amended one to each in-force amender. `seen` guards cycles.
function latestAccepted(id, records, seen = new Set()) {
  const record = records.get(id);
  if (!record || seen.has(id)) return [];
  seen.add(id);
  if (record.state === "superseded") return record.supersededBy ? latestAccepted(record.supersededBy, records, seen) : [];
  if (record.state !== "accepted") return [];
  const amenders = inForceAmenders(id, record, records);
  return amenders.length === 0 ? [id] : amenders.flatMap((amender) => latestAccepted(amender, records, seen));
}

/** One finding per accepted record that a naming record resolves to; a record names a forecast path or a registered, matrix-cited rule ID as a literal string. The grill reads it and cites or disposes it. */
export function lintAdrRequiredReads(body, records, knownRuleIds = new Set()) {
  const forecast = extractSection(stripFencedCode(body), "Size forecast") ?? "";
  const matrix = detectAcDodMatrix(body);
  const ruleText = matrix.found && matrix.valid ? matrix.rows.map((row) => `${row.criterion}\n${row.evidence}`).join("\n") : "";
  // Rule names read tokens as lintRuleOwnerDocsInMatrix does, keeping only registered IDs.
  const ruleNames = (ruleText.match(RULE_ID_CITATION_RE) ?? []).flatMap((token) => knownRuleIds.has(token) ? [token] : (token.match(RULE_ID_SHAPE_RE) ?? []).filter((id) => knownRuleIds.has(id)));
  const pathNames = forecast.split(/\r?\n/).flatMap((line) => FORECAST_LINE_RE.exec(line)?.[3]?.split(",") ?? []).filter(Boolean);
  const matchers = new Map([
    ...pathNames.map((name) => [name, (text) => text.includes(name)]),
    ...ruleNames.map((name) => [name, (text) => new RegExp(`(?<![A-Z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Z0-9-])`).test(text)]),
  ]);
  const names = new Set(matchers.keys());
  const cited = citedAdrNumbers(body);
  const hits = new Map();
  for (const record of records.values()) {
    for (const [name, matches] of matchers) {
      if (!matches(record.text)) continue;
      for (const id of latestAccepted(record.id, records)) {
        if (cited.has(id)) continue;
        const hit = hits.get(id) ?? hits.set(id, new Set()).get(id);
        hit.add(name);
      }
    }
  }
  return [...hits].sort(([a], [b]) => Number(a) - Number(b))
    .map(([id, matched]) => ({ kind: "adr_required_read", id, detail: { file: records.get(id).file, names: [...names].filter((name) => matched.has(name)) } }));
}
// One grammar claims a forecast attempt: a LIST ITEM (marker `-`, `*`, `+`, `N.`, `N)`) whose first token (ignoring `*`, `_`, backtick) is the word `forecast`, or that contains `wloc=` (spaces around `=` allowed). Non-list lines are never claimed. A claimed line that misses FORECAST_LINE_RE is reported, never dropped.
const FORECAST_BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:[*_`]*forecast\b|.*wloc\s*=)/iu;

/** The wloc of every forecast line under `## Size forecast`, in body order (GATE-EXEC-CAP-BRAKES growth limit). */
export const forecastWlocs = (body) => (extractSection(stripFencedCode(body), "Size forecast") ?? "").split(/\r?\n/)
  .map((line) => FORECAST_LINE_RE.exec(line)?.[2]).filter(Boolean).map(Number);

/**
 * PLAN-SIZE-BAND forecast lines under `## Size forecast`: one line per slice,
 * `- forecast: slice=<id> wloc=<n> files=<path>,<path>`. A missing line and a
 * line at or above the resolved waiverLoc are findings, and so is a forecast
 * bullet that fails to parse (size_forecast_malformed); none can be disposed.
 * softLoc < wloc < waiverLoc gives size_band_above_soft_loc and wloc < minLoc
 * gives size_band_below_min_loc; both are informational and disposable through
 * the results-comment assessment.
 */
export function lintSizeForecast(body, { waiverLoc, softLoc, minLoc }) {
  const section = extractSection(stripFencedCode(body), "Size forecast") ?? "";
  const rawLines = section.split(/\r?\n/);
  const lines = rawLines.map((line) => FORECAST_LINE_RE.exec(line)).filter(Boolean);
  const malformed = rawLines
    .filter((line) => FORECAST_BULLET_RE.test(line) && !FORECAST_LINE_RE.test(line))
    .map((line) => ({ kind: "size_forecast_malformed", id: "size-forecast", detail: { line: line.trim() } }));
  const missing = lines.length === 0
    ? [{ kind: "size_forecast_missing", id: "size-forecast", detail: { reason: "no `- forecast: slice=<id> wloc=<n> files=<path>,<path>` line under `## Size forecast`" } }]
    : [];
  if (lines.length === 0) return [...missing, ...malformed];
  const atWaiver = (wloc) => typeof waiverLoc === "number" && wloc >= waiverLoc;
  const informational = lines.flatMap(([, slice, raw]) => {
    const wloc = Number(raw);
    if (typeof softLoc === "number" && wloc > softLoc && !atWaiver(wloc)) {
      return [{ kind: "size_band_above_soft_loc", id: slice, detail: { wloc, softLoc, message: `split assessment required in the results comment (softLoc ${softLoc})` } }];
    }
    if (typeof minLoc === "number" && wloc < minLoc && !atWaiver(wloc)) {
      return [{ kind: "size_band_below_min_loc", id: slice, detail: { wloc, minLoc, message: `merge assessment required in the results comment (minLoc ${minLoc})` } }];
    }
    return [];
  });
  return [
    ...malformed,
    ...lines
      .filter(([, , wloc]) => atWaiver(Number(wloc)))
      .map(([, slice, wloc]) => ({ kind: "size_forecast_split_required", id: slice, detail: { wloc: Number(wloc), waiverLoc } })),
    ...informational,
  ];
}

/** DESIGN-SIMPLEST-FIRST: a grilled body (one with `## Size forecast`) needs a `## Simplest design` section. */
export function lintSimplestDesign(body) {
  const stripped = stripFencedCode(body);
  if (extractSection(stripped, "Size forecast") === null || extractSection(stripped, "Simplest design")?.trim()) return [];
  return [{ kind: "simplest_design_missing", id: "simplest-design", detail: { reason: "no `## Simplest design` section (minimal approach, rejected alternatives, cost comparison)" } }];
}

/** A contract doc in the forecast `files=` list must be named, backticked, in the AC / DoD matrix so the spec digest covers it. */
export function lintContractDocsInMatrix(body) {
  const section = extractSection(stripFencedCode(body), "Size forecast") ?? "";
  const docs = section.split(/\r?\n/)
    .map((line) => FORECAST_LINE_RE.exec(line)?.[3])
    .filter(Boolean)
    .flatMap((files) => files.split(","))
    .filter((file) => CONTRACT_DOC_RE.test(file));
  if (docs.length === 0) return [];
  const { matrixInvalid, missing } = pathsMissingFromMatrix([...new Set(docs)], body);
  if (matrixInvalid) return [];
  return missing
    .map((doc) => ({ kind: "contract_doc_not_in_matrix", id: doc, detail: { reason: `contract doc \`${doc}\` is in the Size forecast files but no AC / DoD matrix row names it in backticks` } }));
}

const STATE_RE = /\b(?:lock(?:file)?|sentinel|receipt|cache|marker file|plan file)s?\b/i;
const REFUSAL_RE = /\bfail(?:s|ed|ing)?[- ]closed\b/i;
const RECOVERY_ROW_RES = [
  ["crash", /\bcrash/i],
  ["rebuild at the same head", /\bsame[- ]head\b/i],
  ["replacement by a later step", /\breplac(?:e[sd]?|ing|ements?)\b/i],
];

/** REFINE-STATE-RECOVERY-ROWS: matrix rows adding persistent state or a fail-closed refusal need the recovery rows or a named `recovery`. */
export function lintStateRecoveryRows(body) {
  const matrix = detectAcDodMatrix(body);
  if (!matrix.found || !matrix.valid) return [];
  const criteria = matrix.rows.map((row) => row.criterion);
  const text = criteria.join("\n");
  const missing = [
    ...(criteria.some((c) => STATE_RE.test(c)) ? RECOVERY_ROW_RES.filter(([, re]) => !re.test(text)).map(([name]) => name) : []),
    ...(criteria.some((c) => REFUSAL_RE.test(c)) && !/\brecovery\b/i.test(text) ? ["named recovery"] : []),
  ];
  return missing.map((name) => ({ kind: "state_recovery_rows_missing", id: name, detail: { reason: `the matrix adds persistent state or a fail-closed refusal but no row covers: ${name} (REFINE-STATE-RECOVERY-ROWS)` } }));
}

const MERGE_CONDITION_RE = /operator['’]s size approval|gate evidence at the final head/i;

/** A row only the operator's merge-time approval or the gate verdict satisfies cannot be ticked before the gate: it belongs on the prose line. */
export function lintMergeConditionRows(body) {
  const matrix = detectAcDodMatrix(body);
  if (!matrix.found || !matrix.valid) return [];
  return matrix.rows.flatMap((row) => MERGE_CONDITION_RE.test(`${row.criterion}\n${row.evidence}`)
    ? [{ kind: "merge_condition_row", id: String(row.rowNumber), detail: { reason: `matrix row ${row.rowNumber} holds a condition only the operator's merge-time approval or the gate verdict satisfies; move it to the \`Merge conditions, outside the checklist: <conditions>.\` line after the matrix` } }]
    : []);
}

/** A rule ID cited in a matrix row whose owner is a contract doc needs that doc named, backticked, in a matrix row. */
export async function lintRuleOwnerDocsInMatrix(body, repoRoot) {
  const matrix = detectAcDodMatrix(body);
  if (!matrix.found || !matrix.valid) return [];
  const cited = new Set(matrix.rows.flatMap((row) => `${row.criterion}\n${row.evidence}`.match(RULE_ID_CITATION_RE) ?? []));
  if (cited.size === 0) return [];
  const owners = await ruleOwnerIndex(repoRoot);
  const byDoc = new Map();
  for (const token of cited) {
    // Mirror lintRuleIds: the whole token first, the rule-shaped matches inside it only when the token has no owner.
    const ids = owners.has(token) ? [token] : token.match(RULE_ID_SHAPE_RE) ?? [];
    for (const id of ids) {
      const doc = owners.get(id)?.doc;
      if (doc && CONTRACT_DOC_RE.test(doc)) byDoc.set(doc, byDoc.get(doc) ?? id);
    }
  }
  const { missing } = pathsMissingFromMatrix([...byDoc.keys()], body);
  return missing.map((doc) => ({ kind: "contract_doc_not_in_matrix", id: doc, detail: { reason: `rule \`${byDoc.get(doc)}\` is cited in the AC / DoD matrix and owned by contract doc \`${doc}\`, but no matrix row names that doc in backticks` } }));
}

export async function lintSpec({ body, repoRoot }) {
  const rootStat = await stat(repoRoot).catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!rootStat?.isDirectory()) throw Object.assign(new Error(`--repo-root ${repoRoot} is not an existing directory`), { usage: USAGE, exitCode: 1 });
  const findings = [];
  const checks = {};
  const rules = await loadKnownRuleIds(repoRoot);
  if (rules.skipped) {
    checks.rules = { status: "skipped", reason: rules.skipped };
  } else {
    findings.push(...lintRuleIds(body, rules.ids));
    checks.rules = { status: "ran" };
  }
  const { config } = await loadDevLoopConfigStrict({ repoRoot });
  const bounds = resolveSizeBounds(config);
  findings.push(...lintSizeForecast(body, bounds));
  const { minLoc, softLoc, waiverLoc, absoluteHardLoc } = bounds;
  checks.sizeForecast = { status: "ran", band: { minLoc, softLoc, waiverLoc, absoluteHardLoc } };
  findings.push(...lintSimplestDesign(body));
  findings.push(...lintContractDocsInMatrix(body));
  findings.push(...lintStateRecoveryRows(body));
  findings.push(...lintMergeConditionRows(body));
  const forecastDocs = new Set(findings.filter((f) => f.kind === "contract_doc_not_in_matrix").map((f) => f.id));
  findings.push(...(await lintRuleOwnerDocsInMatrix(body, repoRoot)).filter((f) => !forecastDocs.has(f.id)));
  const decisionsDir = path.join(repoRoot, "docs", "decisions");
  const records = await indexDecisionRecords(decisionsDir);
  if (records) {
    findings.push(...lintAdrCitations(body, records), ...lintAdrRequiredReads(body, records, rules.ids));
    checks.adrs = { status: "ran" };
  } else {
    checks.adrs = { status: "skipped", reason: `no decision records directory at ${decisionsDir}` };
  }
  return { ok: true, findings, checks };
}

export function parseSpecLintArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: { help: { type: "boolean", short: "h" }, "body-file": { type: "string" }, "repo-root": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
      strict: true,
    }));
  } catch (error) {
    throw Object.assign(new Error(error.message), { usage: USAGE, exitCode: 1 });
  }
  if (values.help) return { help: true };
  if (!values["body-file"]) throw Object.assign(new Error("Missing required --body-file <path>"), { usage: USAGE, exitCode: 1 });
  return { help: false, bodyFile: values["body-file"], repoRoot: values["repo-root"] ?? process.cwd(), jq: values.jq, silent: values.silent, fields: values.fields };
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const options = parseSpecLintArgs(argv);
    if (options.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const body = await readFile(options.bodyFile, "utf8");
    const result = await lintSpec({ body, repoRoot: path.resolve(options.repoRoot) });
    return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
  } catch (error) {
    stderr.write(`${formatCliError(error, { usage: error.exitCode === 1 ? USAGE : undefined })}\n`);
    return error.exitCode ?? 2;
  }
}

if (isDirectCliRun(import.meta.url)) {
  process.exitCode = await main();
}
