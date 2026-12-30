#!/usr/bin/env node
/**
 * spec-lint (GRILL-SPEC-LINT)
 *
 * Lint of an issue body against the rule registry and the decision
 * records. It reads local files; with --issue it makes one GitHub read. Semantic
 * contradiction between an AC row and a rule or ADR stays with the grill and
 * the spec-authority judge.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { escapeRegExp } from "@dev-loops/core/loop/normalize";
import { parseArgs } from "node:util";

import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { extractSection, stripFencedCode } from "@dev-loops/core/loop/markdown-sections";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { detectAcDodMatrix } from "@dev-loops/core/loop/issue-refinement-artifact";
import {
  FORWARD_RULE_REFERENCES,
  NON_RULE_TOKENS,
  RULE_ID_CITATION_RE,
  RULE_ID_SHAPE_RE,
} from "../lib/rule-text.mts";
import { citedAdrNumbers, indexDecisionRecords, inForceAmenders, isMissing, loadKnownRuleIds, type DecisionRecords } from "../lib/decision-records.mts";
import { SPEC_LINT_FINDING_KINDS } from "../lib/spec-lint-finding-kinds.mts";
import { forecastPaths, lintSizeForecast } from "@dev-loops/core/loop/size-forecast";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { isConfigSource } from "../lib/gate-config-sources.mts";
import { fetchIssueBody } from "./_issue-refinement-reader.mts";

const USAGE = `Usage: dev-loops loop spec-lint (--body-file <path> | --issue <number>) [--repo-root <path>]

Lint an issue body against skills/docs/required-rules.json and docs/decisions; a broken .devloops fails the lint.

  --body-file <path>   File that holds the issue body
  --issue <number>     Fetch that issue's body from the origin remote of --repo-root instead of --body-file (the lint then reads GitHub once); the issue's own ADR (number padded to four digits) is not reported as unknown_adr
  --repo-root <path>   Repository root to lint against (default: cwd)

Output (stdout, JSON):
  { "ok": true, "findings": [{ "kind", "id", "detail" }],
    "advisories": [{ "kind": "adr_path_match", "id", "detail": { "file", "names" } }],
    "checks": { "sizeForecast": { "status": "ran" },
                "rules": { "status": "ran" } | { "status": "skipped", "reason" },
                "adrs":  { "status": "ran" } | { "status": "skipped", "reason" } } }

${SPEC_LINT_FINDING_KINDS}
ADR citation forms: "ADR NNNN", "ADR-<digits>" and docs/decisions/NNNN-*.md links.

${JQ_OUTPUT_USAGE}

Exit codes: 0 lint completed (with or without findings); 1 usage error;
2 malformed required-rules.json, a .devloops config error, another runtime error, or an invalid --jq filter.`;

export function lintRuleIds(body: string, knownIds: Set<string>) {
  const seen = new Set<string>();
  const findings: Finding[] = [];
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

interface Finding {
  kind: string;
  id: string;
  detail: object;
}

export function lintAdrCitations(body: string, records: DecisionRecords, ownAdr: string | undefined) {
  const cited = citedAdrNumbers(body);
  const findings: Finding[] = [];
  for (const id of cited) {
    const record = records.get(id);
    if (!record) {
      // The issue's own ADR (ADR-PATH-NUMBERING) is written after the spec, so it cannot exist yet.
      if (id === ownAdr) continue;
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
      .map((amender) => ({ id: amender, file: records.get(amender)?.file, amenderCited: cited.has(amender) }))
      .filter((amender) => !amender.amenderCited);
    if (amenders.length > 0) findings.push({ kind: "adr_amended", id, detail: { amenders } });
  }
  return findings;
}

// The accepted record a mention of `id` resolves to: a superseded record goes to its superseder, an amended one to each in-force amender. `seen` guards cycles.
function latestAccepted(id: string, records: DecisionRecords, seen = new Set<string>()): string[] {
  const record = records.get(id);
  if (!record || seen.has(id)) return [];
  seen.add(id);
  if (record.state === "superseded") return record.supersededBy ? latestAccepted(record.supersededBy, records, seen) : [];
  if (record.state !== "accepted") return [];
  const amenders = inForceAmenders(id, record, records);
  return amenders.length === 0 ? [id] : amenders.flatMap((amender) => latestAccepted(amender, records, seen));
}

/**
 * One entry per accepted record that a naming record resolves to. A record that names a registered, matrix-cited
 * rule ID as a literal string is a `required` finding (the grill cites or disposes it). A record that names a
 * forecast `files=` path outside the config sources is an `advisory` (no disposition duty).
 */
export function lintAdrReads(body: string, records: DecisionRecords, knownRuleIds = new Set<string>()) {
  const matrix = detectAcDodMatrix(body);
  const ruleText = matrix.found && matrix.valid ? matrix.rows.map((row) => `${row.criterion}\n${row.evidence}`).join("\n") : "";
  // Rule names keep only registered IDs.
  const ruleNames = (ruleText.match(RULE_ID_CITATION_RE) ?? []).flatMap((token) => knownRuleIds.has(token) ? [token] : (token.match(RULE_ID_SHAPE_RE) ?? []).filter((id) => knownRuleIds.has(id)));
  type Matcher = [string, (text: string) => boolean];
  const matchers = new Map<string, Matcher[1]>([
    // A whole path token: not inside a longer path (`test/<path>`, `<path>.bak`); a sentence-final `<path>.` matches.
    ...forecastPaths(body).filter((name) => !isConfigSource(name)).map((name): Matcher => [name, (text) => new RegExp(`(?<![\\w./-])(?:\\.{1,2}\\/)*${escapeRegExp(name)}(?![\\w/-])(?!\\.\\w)`).test(text)]),
    ...ruleNames.map((name): Matcher => [name, (text) => new RegExp(`(?<![A-Z0-9-])${escapeRegExp(name)}(?![A-Z0-9-])`).test(text)]),
  ]);
  const names = new Set(matchers.keys());
  const ruleSet = new Set(ruleNames);
  const cited = citedAdrNumbers(body);
  const hits = new Map<string, Set<string>>();
  for (const record of records.values()) {
    for (const [name, matches] of matchers) {
      if (!matches(record.text)) continue;
      for (const id of latestAccepted(record.id, records)) {
        if (cited.has(id)) continue;
        const hit = hits.get(id) ?? new Set<string>();
        hits.set(id, hit.add(name));
      }
    }
  }
  const hasRule = ([, matched]: [string, Set<string>]) => [...matched].some((name) => ruleSet.has(name));
  const entry = (kind: string, id: string, matched: Set<string>) => ({ kind, id, detail: { file: records.get(id)?.file, names: [...names].filter((name) => matched.has(name)) } });
  const sorted = [...hits].sort(([a], [b]) => Number(a) - Number(b));
  return {
    // A record that names a rule ID keeps the duty; its path names ride along in the detail.
    required: sorted.filter(hasRule).map(([id, matched]) => entry("adr_required_read", id, matched)),
    advisory: sorted.filter((hit) => !hasRule(hit)).map(([id, matched]) => entry("adr_path_match", id, matched)),
  };
}
/** DESIGN-SIMPLEST-FIRST: a grilled body (one with an `## AC / DoD matrix` or a `## Size forecast`) needs a `## Simplest design` section. */
export function lintSimplestDesign(body: string) {
  const stripped = stripFencedCode(body);
  if ((extractSection(stripped, "AC / DoD matrix") === null && extractSection(stripped, "Size forecast") === null) || extractSection(stripped, "Simplest design")?.trim()) return [];
  return [{ kind: "simplest_design_missing", id: "simplest-design", detail: { reason: "no `## Simplest design` section (minimal approach, rejected alternatives, cost comparison)" } }];
}

const STATE_RE = /\b(?:lock(?:file)?|sentinel|receipt|cache|marker file|plan file)s?\b/i;
const REFUSAL_RE = /\bfail(?:s|ed|ing)?[- ]closed\b/i;
const RECOVERY_ROW_RES: [string, RegExp][] = [
  ["crash", /\bcrash/i],
  ["rebuild at the same head", /\bsame[- ]head\b/i],
  ["replacement by a later step", /\breplac(?:e[sd]?|ing|ements?)\b/i],
];

/** REFINE-STATE-RECOVERY-ROWS: matrix rows adding persistent state or a fail-closed refusal need the recovery rows or a named `recovery`. */
export function lintStateRecoveryRows(body: string) {
  const matrix = detectAcDodMatrix(body);
  if (!matrix.found || !matrix.valid) return [];
  const criteria = matrix.rows.map((row) => row.criterion || row.evidence);
  const text = criteria.join("\n");
  const missing = [
    ...(criteria.some((c) => STATE_RE.test(c)) ? RECOVERY_ROW_RES.filter(([, re]) => !re.test(text)).map(([name]) => name) : []),
    ...(criteria.some((c) => REFUSAL_RE.test(c)) && !/\brecovery\b/i.test(text) ? ["named recovery"] : []),
  ];
  return missing.map((name) => ({ kind: "state_recovery_rows_missing", id: name, detail: { reason: `the matrix adds persistent state or a fail-closed refusal but no row covers: ${name} (REFINE-STATE-RECOVERY-ROWS)` } }));
}

export async function lintSpec({ body, repoRoot, issue }: { body: string; repoRoot: string; issue?: number | string }) {
  const rootStat = await stat(repoRoot).catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!rootStat?.isDirectory()) throw Object.assign(new Error(`--repo-root ${repoRoot} is not an existing directory`), { usage: USAGE, exitCode: 1 });
  const findings: Finding[] = [];
  const advisories: Finding[] = [];
  const checks: Partial<Record<"rules" | "sizeForecast" | "adrs", { status: string; reason?: string }>> = {};
  const rules = await loadKnownRuleIds(repoRoot);
  if (rules.ids === undefined) {
    checks.rules = { status: "skipped", reason: rules.skipped };
  } else {
    findings.push(...lintRuleIds(body, rules.ids));
    checks.rules = { status: "ran" };
  }
  // A broken .devloops still fails the lint (CONFIG-LOAD-FAIL-CLOSED), though no size bound is read from it any more.
  await loadDevLoopConfigStrict({ repoRoot });
  findings.push(...lintSizeForecast(body));
  checks.sizeForecast = { status: "ran" };
  findings.push(...lintSimplestDesign(body));
  findings.push(...lintStateRecoveryRows(body));
  const decisionsDir = path.join(repoRoot, "docs", "decisions");
  const records = await indexDecisionRecords(decisionsDir);
  if (records) {
    const ownAdr = issue === undefined ? undefined : String(issue).padStart(4, "0");
    const reads = lintAdrReads(body, records, rules.ids);
    findings.push(...lintAdrCitations(body, records, ownAdr), ...reads.required);
    advisories.push(...reads.advisory);
    checks.adrs = { status: "ran" };
  } else {
    checks.adrs = { status: "skipped", reason: `no decision records directory at ${decisionsDir}` };
  }
  return { ok: true, findings, advisories, checks };
}

interface Options extends OutputOptions {
  bodyFile?: string;
  issue?: number;
  repoRoot?: string;
}

function parseValues(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      options: { help: { type: "boolean", short: "h" }, "body-file": { type: "string" }, issue: { type: "string" }, "repo-root": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
      strict: true,
    }).values;
  } catch (error) {
    try {
      rethrowParseArgsError(error, { help: true });
    } catch (refusal) {
      throw Object.assign(refusal as Error, { usage: USAGE, exitCode: 1 });
    }
  }
}

export function parseSpecLintArgs(argv: readonly string[]): Options {
  const values = parseValues(argv);
  if (values.help) return { help: true };
  const fromIssue = values.issue !== undefined;
  if (fromIssue === (values["body-file"] !== undefined) || values["body-file"] === "") {
    throw Object.assign(new Error("Provide exactly one of --body-file <path> or --issue <number>"), { usage: USAGE, exitCode: 1 });
  }
  if (fromIssue && !/^[1-9]\d*$/.test(values.issue as string)) throw Object.assign(new Error(`Invalid --issue ${values.issue}`), { usage: USAGE, exitCode: 1 });
  return { help: false, bodyFile: values["body-file"], issue: fromIssue ? Number(values.issue) : undefined, repoRoot: values["repo-root"] ?? process.cwd(), jq: values.jq, silent: values.silent, fields: values.fields };
}

interface Seams {
  fetchBody?: typeof fetchIssueBody;
  detectRepo?: typeof detectRepoSlug;
}

const usageError = (message: string) => Object.assign(new Error(message), { usage: USAGE, exitCode: 1 });
const exitCodeOf = (error: unknown) => (error as { exitCode?: number }).exitCode;

async function operate(options: Options, { fetchBody = fetchIssueBody, detectRepo = detectRepoSlug }: CommandContext & Seams) {
  // cast: the parser sets the root and one body source for a run without --help.
  const repoRoot = path.resolve(options.repoRoot as string);
  let body: string;
  if (options.issue === undefined) {
    body = await readFile(options.bodyFile as string, "utf8");
  } else {
    const repoError = "--issue needs a GitHub checkout: no owner/name repository detected from --repo-root";
    const repoInput = detectRepo(repoRoot);
    if (!repoInput) throw usageError(repoError);
    let repo: string;
    try {
      const { owner, name } = parseRepoSlug(repoInput, { errorMessage: repoError });
      repo = `${owner}/${name}`;
    } catch (error) {
      throw usageError((error as Error).message);
    }
    body = await fetchBody({ repo, issue: options.issue });
  }
  return lintSpec({ body, repoRoot, issue: options.issue });
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseSpecLintArgs,
  operate,
  formatArgumentError: (error) => formatCliError(error, { usage: USAGE }),
  formatError: (error) => formatCliError(error, { usage: exitCodeOf(error) === 1 ? USAGE : undefined }),
  errorExit: (error) => exitCodeOf(error) ?? 2,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
