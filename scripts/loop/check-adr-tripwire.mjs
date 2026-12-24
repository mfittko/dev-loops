#!/usr/bin/env node
/**
 * check-adr-tripwire
 *
 * Fail-closed ADR tripwire for decision-shaped PRs. A lazy
 * tripwire, not an ADR-worthiness classifier: it detects a few
 * high-signal mechanical surfaces and requires an ADR (or an explicit
 * waiver) alongside them, converting the advisory-first remainder of
 * `ADR-WORTHY-PERSIST` into a fail-closed gate for exactly those cases.
 * A contract-doc edit is not a trigger (ADR 3782).
 *
 * Trigger classes (any one trips the check):
 *  1. gate-config: the shared gate defaults
 *     `packages/core/src/config/extension-defaults.yaml` except angle prose and comments.
 *  2. rule-modality reversal: the same `<!-- rule: ID -->` marker whose
 *     RFC-2119 modality family (MUST/SHALL vs SHOULD vs MAY) changed between
 *     the base and head content of a changed `skills/docs/*.md` file. A
 *     changed rule-bearing file whose base+head content cannot BOTH be read
 *     fails closed (unresolvable-rule-scan) rather than silently passing.
 *  3. devloops-proportionality: a changed devloops config source
 *     (the `.devloops` family or `.pi/dev-loop/defaults.*`) whose
 *     GATE-EXEC-PROPORTIONALITY fields (`localImplementation.lightMode.`
 *     `maxFiles`/`maxLines`/`riskPaths`, `gates.fanout.sizeTiers`,
 *     `gates.size.tiers.t3`, `gates.draft.tiers`, `gates.preApproval.tiers`)
 *     differ between base and head — added,
 *     modified, or removed. These fields set review rigor for this repo, so
 *     ANY change (looser OR stricter) is decision-shaped. A changed devloops
 *     config source whose base+head content cannot BOTH be parsed as YAML
 *     fails closed (unresolvable-devloops-scan) rather than silently passing.
 *  4. standing-authorizations-change: the `standingAuthorizations` block of a
 *     changed devloops config source differs between base and head. Only a
 *     docs/decisions record satisfies it; no waiver applies.
 *  5. adr-trigger-path: a changed path (old or new side) matches a
 *     `decisions.triggerPaths` glob of the effective head `.devloops` family
 *     file (ADR 4125).
 *  6. adr-trigger-paths-removed: a changed `.devloops` family drops a glob that
 *     the merge-base list holds.
 *
 * A leftover `adr-tripwire:allow standing-authorization ...` line never
 * waives: it is an invalid marker, like a bare one.
 *
 * Satisfaction: the diff adds or updates a `docs/decisions/NNNN-*.md` record,
 * or the PR body carries a one-line waiver marker
 * `adr-tripwire:allow <reason>` (mirroring `secret-scan:allow`'s
 * marker-plus-reason shape). The waiver is body-derived, so both enforcement
 * paths (ready-for-review.mjs and the raw `gh pr ready` hook,
 * pre-pr-ready-gate.mjs) honor it without any flag surface — the reason lives
 * durably in the same PR description a reviewer already reads.
 *
 * Pure computation (no git I/O) lives in `computeAdrTripwire`; the git-side
 * wrapper is `evaluateAdrTripwire`, mirroring `evaluatePrSizeBudget` in
 * check-size-budget.mjs. The existing ADR-shape validator
 * (`scripts/docs/validate-decision-records.mjs`) is deliberately untouched.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { assertPlausibleRef, requireTokenValue } from "../_cli-primitives.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage: check-adr-tripwire.mjs --base <ref> [--head <ref>] [--pr-body-file <path>]

Fail-closed ADR tripwire for decision-shaped PRs (issue #1867): a diff
touching a decision-shaped surface must also add or update a
docs/decisions/NNNN-*.md record. The surfaces are
extension-defaults.yaml (except angle prompt, developer-checklist and comments;
invalid YAML trips the check), a rule-modality
(MUST/SHOULD/MAY) reversal on an existing <!-- rule: ID -->, a changed
devloops config source (.devloops family or .pi/dev-loop/defaults.{yaml,yml,json}) whose
GATE-EXEC-PROPORTIONALITY field differs (localImplementation.lightMode.maxFiles/
maxLines/riskPaths, gates.fanout.sizeTiers), a changed
standingAuthorizations block, a changed path (old or new side) that matches a glob
in decisions.triggerPaths of the head .devloops family file (adr-trigger-path;
.pi/dev-loop/defaults.* is not read), and a glob removed from that list
(adr-trigger-paths-removed). Instead of the record, the PR body may carry the
one-line waiver marker 'adr-tripwire:allow <reason>' (not for
standingAuthorizations). Emits pass | block.

Required:
  --base <ref>          Git ref to diff against (git diff <ref>...<head>)

Optional:
  --head <ref>          Git ref for the PR head (default: HEAD)
  --pr-body-file <path> File holding the PR body (waiver surface); default:
                        no body — a waiver can then never be honored

A standingAuthorizations change is satisfied only by a docs/decisions record; a
leftover standing-authorization line never waives.

Exit codes:
   0  pass (no trigger, or trigger satisfied by an ADR / valid waiver)
   1  block — a decision-shaped surface was touched without an ADR or waiver
   2  argument/usage error

Output (stdout, JSON):
  {
    "ok": true|false,          // false on a block — the CLI exits 1 on a block,
                               // 0 on pass, 2 on a usage error (fail-closed)
    "outcome": "pass"|"block",
    "satisfiedBy": "adr"|"waiver"|null,
    "triggers": [{ "type": "gate-config"|"rule-modality-reversal"|"unresolvable-rule-scan"|"devloops-proportionality"|"standing-authorizations-change"|"unresolvable-devloops-scan"|"adr-trigger-path"|"adr-trigger-paths-removed", "path": "...", ... }],
    "adrFiles": ["docs/decisions/0052-..."],
    "waiver": { "requested": false, "valid": false, "reason": null },
                               // a leftover standing-authorization line sets
                               // "standing": true and is never valid
    "reasons": []
  }

${JQ_OUTPUT_USAGE}`;

const parseError = buildParseError(USAGE);

// ---------------------------------------------------------------------------
// Path matchers
// ---------------------------------------------------------------------------

export const ADR_PATH_RE = /^docs\/decisions\/\d{4}-[a-z0-9-]+\.md$/u;
export const GATE_CONFIG_PATH = "packages/core/src/config/extension-defaults.yaml";
// The repo-root devloops config-source family — every filename
// loadDevLoopConfig (packages/core/src/config/config.mjs) itself probes, in
// its own probe order: the bare `.devloops` and its `.yaml`/`.yml`/`.json`
// variants. A proportionality-field change landing in ANY one of these is
// exactly as decision-shaped as a change to the bare filename — scanning only
// the bare name would let a repo bypass the ADR requirement by simply
// authoring `.devloops.yaml` instead.
export const DEVLOOPS_CONFIG_PATHS = Object.freeze([".devloops", ".devloops.yaml", ".devloops.yml", ".devloops.json"]);
const touchesFamily = (f) => DEVLOOPS_CONFIG_PATHS.includes(f.path) || DEVLOOPS_CONFIG_PATHS.includes(f.origPath);
const piDefaultsPaths = [".pi/dev-loop/defaults.yaml", ".pi/dev-loop/defaults.yml", ".pi/dev-loop/defaults.json"];
const touchesPiDefaults = (file) => piDefaultsPaths.includes(file.origPath) || piDefaultsPaths.includes(file.path);
const PROPORTIONALITY_PATHS = new Set([...DEVLOOPS_CONFIG_PATHS, ...piDefaultsPaths]);
export const isConfigSource = (name) => name === GATE_CONFIG_PATH || PROPORTIONALITY_PATHS.has(name);
// Back-compat alias for the single canonical (bare) filename — still the
// path recorded on a matched trigger/scan entry.
export const DEVLOOPS_CONFIG_PATH = DEVLOOPS_CONFIG_PATHS[0];
// GATE-EXEC-PROPORTIONALITY fields: the cap (maxFiles/maxLines) and
// risk-path denylist ADDITION live here. Any base-vs-head value change on one
// of these dotted paths is decision-shaped — see the class-4 doc comment above.
export const DEVLOOPS_PROPORTIONALITY_FIELD_PATHS = Object.freeze([
  ["localImplementation", "lightMode", "maxFiles"],
  ["localImplementation", "lightMode", "maxLines"],
  ["localImplementation", "lightMode", "riskPaths"],
  ["gates", "fanout", "sizeTiers"],
  ["gates", "size", "tiers", "t3"],
  ["gates", "draft", "tiers"],
  ["gates", "preApproval", "tiers"],
]);
const WAIVER_RE = /^\s*adr-tripwire:allow[ \t]+(\S.*?)\s*$/u;
const STANDING_REASON_RE = /^standing-authorization(?:\s|$)/u;

/** True when the path is a markdown doc under skills/docs (rule-marker scan surface). */
function isSkillsDocsMarkdown(p) {
  return p.startsWith("skills/docs/") && p.endsWith(".md");
}

/** Deep-get a dotted field path from a parsed object; undefined when any segment is absent or the value isn't traversable. */
function getFieldPath(obj, segments) {
  let cur = obj;
  for (const seg of segments) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * Extract the GATE-EXEC-PROPORTIONALITY field values from parsed `.devloops`
 * content, as a stable dotted-key record so two extractions can be compared
 * by value regardless of object key order. Absent fields read as `null`
 * (distinct from `undefined`, which JSON/stable comparisons could drop).
 */
function extractProportionalityFields(parsed) {
  const out = {};
  for (const segments of DEVLOOPS_PROPORTIONALITY_FIELD_PATHS) {
    out[segments.join(".")] = getFieldPath(parsed, segments) ?? null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rule-marker modality extraction (lexical, deliberately simple)
// ---------------------------------------------------------------------------

const RULE_MARKER_RE = /<!--\s*rule:\s*([A-Z][A-Z0-9-]*)\s*-->/gu;
// Non-global sibling for boolean line tests — a global regex's .test()
// advances lastIndex across calls and corrupts subsequent results.
const RULE_MARKER_LINE_RE = /<!--\s*rule:\s*[A-Z][A-Z0-9-]*\s*-->/u;
const MODALITY_RE = /\b(MUST NOT|SHALL NOT|SHOULD NOT|MAY NOT|MUST|SHALL|SHOULD|MAY)\b/u;

function modalityFamily(keyword) {
  if (keyword === "MUST" || keyword === "SHALL" || keyword === "MUST NOT" || keyword === "SHALL NOT") return "must";
  if (keyword === "SHOULD" || keyword === "SHOULD NOT") return "should";
  return "may"; // MAY / MAY NOT
}

/**
 * Extract `ruleId -> modality family ("must"|"should"|"may"|null)` from
 * markdown content. For each `<!-- rule: ID -->` marker, scan the marker's
 * own line and then following lines until the next marker, a blank line, or
 * a bounded 3-line window — the first RFC-2119 keyword wins. Covers both
 * marker-inline rows (contract tables) and own-line markers with the rule
 * sentence beneath. Lexical and judgment-free by design; the tripwire's
 * waiver absorbs over-triggers.
 */
export function extractRuleModalities(content) {
  const modalities = new Map();
  if (typeof content !== "string" || content.length === 0) return modalities;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    for (const m of lines[i].matchAll(RULE_MARKER_RE)) {
      if (modalities.has(m[1])) continue;
      let family = null;
      const remainder = lines[i].slice((m.index ?? 0) + m[0].length).split("<!--")[0];
      const km = MODALITY_RE.exec(remainder);
      if (km) {
        family = modalityFamily(km[1]);
      } else {
        for (let j = i + 1; j < Math.min(i + 4, lines.length); j += 1) {
          if (lines[j].trim() === "" || RULE_MARKER_LINE_RE.test(lines[j])) break;
          const next = MODALITY_RE.exec(lines[j]);
          if (next) { family = modalityFamily(next[1]); break; }
        }
      }
      modalities.set(m[1], family);
    }
  }
  return modalities;
}

// ---------------------------------------------------------------------------
// Diff name-status parsing (handles rename rows: R<score>\told\tnew)
// ---------------------------------------------------------------------------

export function parseNameStatus(output) {
  if (typeof output !== "string" || output.length === 0) return [];
  const files = [];
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    if (parts.length >= 3) {
      files.push({ status, path: unquoteGitPath(parts[2]), origPath: unquoteGitPath(parts[1]) });
    } else if (parts.length === 2 && parts[1] !== "") {
      files.push({ status, path: unquoteGitPath(parts[1]), origPath: null });
    }
  }
  return files;
}

/**
 * Undo git's C-quoting of non-plain paths (a leading `"` with backslash
 * escapes — \t, \n, \" , \\, and \NNN octal). Plain paths pass through
 * unchanged; a quoted path that survives unquoting unchanged is impossible
 * (git only quotes when quoting is REQUIRED), so a decode bug cannot invert
 * into a silent false-negative on a plain path.
 */
export function unquoteGitPath(p) {
  if (typeof p !== "string" || !p.startsWith("\"") || !p.endsWith("\"") || p.length < 2) return p;
  const body = p.slice(1, -1);
  // git C-quotes raw BYTES: a multi-byte UTF-8 char arrives as a run of \NNN
  // octal escapes, so decode through a byte buffer (named escapes become
  // their single code points; everything else passes through as UTF-8).
  const bytes = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "\\") {
      const next = body[i + 1];
      if (next === "t") { bytes.push(0x09); i += 1; continue; }
      if (next === "n") { bytes.push(0x0a); i += 1; continue; }
      if (next === "\\") { bytes.push(0x5c); i += 1; continue; }
      if (next === '"') { bytes.push(0x22); i += 1; continue; }
      const oct = /^([0-7]{3})/.exec(body.slice(i + 1));
      if (oct) { bytes.push(parseInt(oct[1], 8)); i += 3; continue; }
    }
    for (const b of Buffer.from(body[i], "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

// ---------------------------------------------------------------------------
// Pure computation
// ---------------------------------------------------------------------------

function gateDecisions(raw) {
  const config = parseYaml(raw);
  if (!config?.gates || typeof config.gates !== "object" || Array.isArray(config.gates)) return config;
  // Copy the path so YAML aliases outside gates retain every key.
  const gates = { ...config.gates };
  for (const [key, gate] of Object.entries(gates)) {
    if (!Array.isArray(gate?.angles)) continue;
    const angles = gate.angles.map((angle) => {
      if (!angle || typeof angle !== "object" || Array.isArray(angle)) return angle;
      const { prompt, "developer-checklist": checklist, ...decision } = angle;
      return decision;
    });
    gates[key] = { ...gate, angles };
  }
  return { ...config, gates };
}

// The first existing family file.
const effectiveFamilyName = (contents) => DEVLOOPS_CONFIG_PATHS.find((name) => contents[name] != null);

// Anything but a list of non-empty strings reads as []; the config schema refuses it at the gates.
function triggerGlobs(contents) {
  try {
    const list = parseYaml(contents[effectiveFamilyName(contents)] ?? "")?.decisions?.triggerPaths;
    return Array.isArray(list) && list.every((g) => typeof g === "string" && g.trim()) ? list.map((g) => g.trim()) : [];
  } catch {
    return [];
  }
}

/**
 * Compute the ADR-tripwire outcome for one diff. Pure — no git, no fs — so
 * fixtures can drive every branch directly.
 *
 * @param {object} input
 * @param {string} [input.nameStatusOutput] — `git diff --name-status` output
 * @param {Object<string,string>} [input.baseContents] — path → file content at base
 * @param {Object<string,string>} [input.headContents] — path → file content at head
 * @param {string} [input.prBody] — PR body text (the waiver surface)
 */
export function computeAdrTripwire({
  nameStatusOutput = "",
  baseContents = {},
  headContents = {},
  prBody = "",
} = {}) {
  const files = parseNameStatus(nameStatusOutput);
  const triggers = [];

  for (const file of files) {
    if (file.path === GATE_CONFIG_PATH || file.origPath === GATE_CONFIG_PATH) {
      const base = baseContents[GATE_CONFIG_PATH];
      const head = headContents[GATE_CONFIG_PATH];
      try {
        if (base != null && head != null && isDeepStrictEqual(gateDecisions(base), gateDecisions(head))) continue;
      } catch { /* Invalid YAML needs the same decision record as a decision change. */ }
      triggers.push({ type: "gate-config", path: GATE_CONFIG_PATH });
    }
  }

  // devloops-proportionality scan: a changed config source whose
  // GATE-EXEC-PROPORTIONALITY fields differ between base and head — added,
  // modified, or removed (an absent side reads as "no fields set", `{}`, not
  // a parse failure; only genuinely unparsable YAML fails closed).
  const configChanges = files.flatMap((file) => {
    const from = PROPORTIONALITY_PATHS.has(file.origPath);
    const to = PROPORTIONALITY_PATHS.has(file.path);
    // A move between layers can activate a shadowed cap even for an R100 rename.
    if (from && to && DEVLOOPS_CONFIG_PATHS.includes(file.origPath) !== DEVLOOPS_CONFIG_PATHS.includes(file.path)) {
      return [{ path: file.origPath }, { path: file.path }];
    }
    return from || to ? [file] : [];
  });
  // Even an empty override can change which variant selectConfigSource reads.
  if (files.some(touchesPiDefaults)) {
    const origPath = piDefaultsPaths.find((name) => baseContents[name] != null);
    const path = piDefaultsPaths.find((name) => headContents[name] != null);
    if (origPath && path && origPath !== path && !files.some((f) => f.origPath === origPath && f.path === path)) {
      configChanges.push({ origPath, path });
    }
  }
  for (const file of configChanges) {
    const baseRaw = (PROPORTIONALITY_PATHS.has(file.origPath) ? baseContents[file.origPath] : undefined) ?? baseContents[file.path] ?? null;
    const headRaw = PROPORTIONALITY_PATHS.has(file.path) ? (headContents[file.path] ?? null) : null;
    let baseParsed = {};
    let headParsed = {};
    let unresolvable = false;
    if (baseRaw != null) {
      try { baseParsed = parseYaml(baseRaw) ?? {}; } catch { unresolvable = true; }
    }
    if (headRaw != null) {
      try { headParsed = parseYaml(headRaw) ?? {}; } catch { unresolvable = true; }
    }
    if (unresolvable) {
      triggers.push({ type: "unresolvable-devloops-scan", path: file.path });
      continue;
    }
    const baseFields = extractProportionalityFields(baseParsed);
    const headFields = extractProportionalityFields(headParsed);
    const changedFields = Object.keys(baseFields).filter(
      (k) => JSON.stringify(baseFields[k]) !== JSON.stringify(headFields[k]),
    );
    if (changedFields.length > 0) {
      triggers.push({ type: "devloops-proportionality", path: file.path, fields: changedFields });
    }
  }

  const changedFamilyFile = files.find(touchesFamily);
  if (changedFamilyFile) {
    // standingAuthorizations: the reader takes the effective first-existing
    // family file, so compare the effective block at base and at head (a
    // deleted shadowing file can expose a shadowed record). Any change is
    // decision-shaped and satisfied only by a decision record.
    const effectiveBlock = (contents) => {
      const name = effectiveFamilyName(contents);
      if (name === undefined) return "null";
      try { return JSON.stringify(parseYaml(contents[name])?.standingAuthorizations ?? null); } catch { return `unparseable:${contents[name]}`; }
    };
    if (effectiveBlock(baseContents) !== effectiveBlock(headContents)) {
      triggers.push({ type: "standing-authorizations-change", path: changedFamilyFile.path });
    }
  }

  // Matching the head list alone is sound: a list that passes the removal check holds every merge-base glob.
  const headGlobs = triggerGlobs(headContents);
  for (const file of files) {
    for (const glob of headGlobs) {
      const path = [file.path, file.origPath].find((p) => matchesGlob(p, glob));
      if (path === undefined) continue;
      triggers.push({ type: "adr-trigger-path", path, glob });
      break;
    }
  }
  if (changedFamilyFile) {
    const globs = triggerGlobs(baseContents).filter((g) => !headGlobs.includes(g));
    if (globs.length > 0) triggers.push({ type: "adr-trigger-paths-removed", path: changedFamilyFile.path, globs });
  }

  // Rule-modality reversal scan over changed skills/docs markdown. Only
  // changed rule-BEARING content matters; an unscannable rule-bearing file
  // (missing base AND head content, or one side absent while the other
  // carries rules) fails closed — silence must mean "scanned, no reversal",
  // never "could not read".
  for (const file of files) {
    if (!isSkillsDocsMarkdown(file.path) && !(file.origPath && isSkillsDocsMarkdown(file.origPath))) continue;
    const base = (file.origPath ? baseContents[file.origPath] : undefined) ?? baseContents[file.path] ?? null;
    const head = headContents[file.path] ?? null;
    const baseModal = base != null ? extractRuleModalities(base) : null;
    const headModal = head != null ? extractRuleModalities(head) : null;
    const ruleCount = (m) => (m ? [...m.keys()].length : 0);
    if (baseModal == null && headModal == null) {
      triggers.push({ type: "unresolvable-rule-scan", path: file.path });
      continue;
    }
    if (baseModal == null || headModal == null) {
      if (ruleCount(baseModal) > 0 || ruleCount(headModal) > 0) {
        triggers.push({ type: "unresolvable-rule-scan", path: file.path });
      }
      continue;
    }
    for (const [ruleId, family] of headModal) {
      const before = baseModal.get(ruleId);
      // A brand-new rule (no base modality) is not a reversal. A reversal is
      // any change of the rule's enforcement modality: MUST↔SHOULD↔MAY in
      // either direction, a keyword stripped to nothing (family null — the
      // rule keeps its marker but loses its RFC-2119 obligation), or the
      // rule removed outright from a still-present rule-bearing doc.
      if (before != null && (family == null || before !== family)) {
        triggers.push({ type: "rule-modality-reversal", path: file.path, ruleId, from: before, to: family ?? "none" });
      }
    }
    // A rule present at base but absent at head is the deletion form of the
    // same reversal (marker removed from a doc that still exists).
    for (const [ruleId, before] of baseModal) {
      if (before != null && !headModal.has(ruleId)) {
        triggers.push({ type: "rule-modality-reversal", path: file.path, ruleId, from: before, to: "none" });
      }
    }
  }

  // Satisfaction counts only rows that ADD or UPDATE a record — a DELETED
  // decision record is the opposite of ADR presence and never satisfies, and
  // the reserved 0000-template row is not a record (ADR-PATH-NUMBERING).
  const adrFiles = files
    .filter((f) => !f.status.startsWith("D") && ADR_PATH_RE.test(f.path) && f.path !== "docs/decisions/0000-template.md")
    .map((f) => f.path);

  // Waiver scan is FIRST-marker-wins: the first line carrying the marker —
  // bare or with a reason — stops the scan. A bare marker (no reason) is
  // invalid and therefore invalidates a later valid marker: the reason is
  // the durable evidence a reviewer reads; without it the marker is
  // decorative. Deliberate strictness, documented here.
  const WAIVER_BARE_RE = /^\s*adr-tripwire:allow\s*$/u;
  let waiver = { requested: false, valid: false, reason: null };
  if (typeof prBody === "string" && prBody.length > 0) {
    for (const line of prBody.split("\n")) {
      const bare = WAIVER_BARE_RE.test(line);
      const m = WAIVER_RE.exec(line);
      if (bare || m) {
        const reason = m ? m[1].trim() : "";
        if (STANDING_REASON_RE.test(reason)) {
          // A standing-authorization line is an invalid marker, like a bare one.
          waiver = { requested: true, valid: false, reason, standing: true };
        } else {
          waiver = { requested: true, valid: reason.length > 0, reason: reason.length > 0 ? reason : null };
        }
        break;
      }
    }
  }

  if (triggers.length === 0) {
    return { ok: true, outcome: "pass", satisfiedBy: null, triggers, adrFiles, waiver, reasons: [] };
  }

  if (adrFiles.length > 0) {
    return { ok: true, outcome: "pass", satisfiedBy: "adr", triggers, adrFiles, waiver, reasons: [] };
  }

  // A change to the standingAuthorizations block is satisfied only by a record.
  const policyChange = triggers.some((t) => t.type === "standing-authorizations-change");
  if (waiver.valid && !policyChange) {
    return { ok: true, outcome: "pass", satisfiedBy: "waiver", triggers, adrFiles, waiver, reasons: [] };
  }

  const reasons = triggers.map((t) => {
    if (t.type === "standing-authorizations-change") return `${t.path}: standingAuthorizations block changed (only a docs/decisions record satisfies; no waiver applies)`;
    if (t.type === "rule-modality-reversal") return `${t.path}: rule ${t.ruleId} modality reversed ${t.from}→${t.to}`;
    if (t.type === "gate-config") return `${t.path}: shared gate config touched`;
    if (t.type === "unresolvable-rule-scan") return `${t.path}: rule-bearing doc changed but base+head content not both readable (fail-closed)`;
    if (t.type === "devloops-proportionality") return `${t.path}: GATE-EXEC-PROPORTIONALITY field(s) changed (${t.fields.join(", ")})`;
    if (t.type === "unresolvable-devloops-scan") return `${t.path}: changed but base+head content not both parsable as YAML (fail-closed)`;
    if (t.type === "adr-trigger-path") return `${t.path}: matches decisions.triggerPaths glob ${t.glob}`;
    if (t.type === "adr-trigger-paths-removed") return `${t.path}: decisions.triggerPaths glob(s) removed (${t.globs.join(", ")})`;
    return `${t.path}: decision-shaped surface touched`;
  });
  if (waiver.standing) {
    reasons.push("The `adr-tripwire:allow standing-authorization ...` line in the PR body never waives. Add a decision record, or the operator deletes the line in the GitHub UI.");
  }
  reasons.push("ADR tripwire: a decision-shaped surface was touched without adding/updating a docs/decisions/NNNN-*.md record and without a valid `adr-tripwire:allow <reason>` waiver in the PR body. Add a decision record. No agent hand-writes the waiver; the operator adds one in the GitHub UI.");
  return { ok: false, outcome: "block", satisfiedBy: null, triggers, adrFiles, waiver, reasons };
}

// ---------------------------------------------------------------------------
// Git-side wrapper (mirrors evaluatePrSizeBudget)
// ---------------------------------------------------------------------------

function runGit(args, { repoRoot, env }) {
  // stdio ignore on the child's stderr: an expected `git show <ref>:<path>`
  // miss (path absent at that ref) must not leak git's fatal text onto our
  // caller's stderr — both enforcement paths emit JSON there.
  return execFileSync("git", args, { cwd: repoRoot, env, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).toString();
}

/**
 * Evaluate the tripwire against a locally-resolvable base...head diff. Never
 * runs `git fetch` — the caller's flow is responsible for the refs being
 * present locally. Reads `git show` content for every changed skills/docs
 * markdown file (rule-modality reversals) and a changed config source
 * (proportionality field changes, GATE-EXEC-PROPORTIONALITY) at both refs.
 * Always reads the effective `.devloops` family file at head, for
 * `decisions.triggerPaths`.
 */
export async function evaluateAdrTripwire({
  base,
  head = "HEAD",
  prBody = "",
  repoRoot = process.cwd(),
  env = process.env,
} = {}) {
  assertPlausibleRef(base, "--base");
  assertPlausibleRef(head, "--head");
  const gitEnv = gitEnvNoDirOverrides(env);
  const nameStatusOutput = runGit(["diff", "--find-renames", "--name-status", `${base}...${head}`], { repoRoot, env: gitEnv });
  const files = parseNameStatus(nameStatusOutput);
  // Read base contents at the merge base so they match the three-dot diff above.
  let baseRef = base;
  try { baseRef = runGit(["merge-base", base, head], { repoRoot, env: gitEnv }).trim() || base; } catch { /* keep base tip */ }
  const baseContents = {};
  const headContents = {};
  for (const file of files) {
    const isScannedSurface = isSkillsDocsMarkdown(file.path) || (file.origPath && isSkillsDocsMarkdown(file.origPath))
      || isConfigSource(file.path) || isConfigSource(file.origPath);
    if (!isScannedSurface) continue;
    if (file.origPath) {
      try { baseContents[file.origPath] = runGit(["show", `${baseRef}:${file.origPath}`], { repoRoot, env: gitEnv }); } catch { /* absent at base */ }
    } else {
      try { baseContents[file.path] = runGit(["show", `${baseRef}:${file.path}`], { repoRoot, env: gitEnv }); } catch { /* absent at base */ }
    }
    try { headContents[file.path] = runGit(["show", `${head}:${file.path}`], { repoRoot, env: gitEnv }); } catch { /* absent at head */ }
  }
  // Effective-file comparisons also need unchanged siblings.
  for (const [matches, paths] of [[touchesFamily, DEVLOOPS_CONFIG_PATHS], [touchesPiDefaults, piDefaultsPaths]]) {
    if (!files.some(matches)) continue;
    for (const name of paths) {
      if (baseContents[name] === undefined) {
        try { baseContents[name] = runGit(["show", `${baseRef}:${name}`], { repoRoot, env: gitEnv }); } catch { /* absent at base */ }
      }
      if (headContents[name] === undefined) {
        try { headContents[name] = runGit(["show", `${head}:${name}`], { repoRoot, env: gitEnv }); } catch { /* absent at head */ }
      }
    }
  }
  // `git show` also succeeds on a directory, so a family name counts only as a blob.
  const familyTypes = (ref) => new Map(
    runGit(["ls-tree", "--full-tree", ref, "--", ...DEVLOOPS_CONFIG_PATHS], { repoRoot, env: gitEnv })
      .split("\n").filter(Boolean)
      .map((line) => { const [meta, name] = line.split("\t"); return [name, meta.split(" ")[1]]; }),
  );
  const dropNonBlobs = (contents, types) => {
    for (const [name, type] of types) if (type !== "blob") delete contents[name];
  };
  // decisions.triggerPaths applies to every diff, so read the effective family file at head.
  const headTypes = familyTypes(head);
  dropNonBlobs(headContents, headTypes);
  if (files.some(touchesFamily)) dropNonBlobs(baseContents, familyTypes(baseRef));
  const family = DEVLOOPS_CONFIG_PATHS.find((name) => headTypes.get(name) === "blob");
  if (family && headContents[family] === undefined) headContents[family] = runGit(["show", `${head}:${family}`], { repoRoot, env: gitEnv });
  return computeAdrTripwire({ nameStatusOutput, baseContents, headContents, prBody });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseCheckAdrTripwireCliArgs(argv) {
  const options = { help: false, base: undefined, head: "HEAD", prBodyFile: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      base: { type: "string" },
      head: { type: "string" },
      "pr-body-file": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "base") { options.base = requireTokenValue(token, parseError); continue; }
    if (token.name === "head") { options.head = requireTokenValue(token, parseError); continue; }
    if (token.name === "pr-body-file") { options.prBodyFile = requireTokenValue(token, parseError); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.base) throw parseError("check-adr-tripwire requires --base <ref>");
  return options;
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, repoRoot = process.cwd(), env = process.env } = {}) {
  const options = parseCheckAdrTripwireCliArgs(argv);
  if (options.help) { stdout.write(`${USAGE}\n`); return { ok: true, help: true }; }
  let prBody = "";
  if (options.prBodyFile) {
    prBody = readFileSync(options.prBodyFile, "utf8");
  }
  const result = await evaluateAdrTripwire({ base: options.base, head: options.head, prBody, repoRoot, env });
  const payload = { ...result, ok: result.outcome === "pass" };
  if (result.outcome !== "pass") payload.error = "adr_tripwire_block";
  process.exitCode = emitResult(payload, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
  return payload;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    // Exit 2 for ALL errors reaching this catch: buildParseError usage errors
    // and unexpected throws alike (check-size-budget's CLI contract). A block
    // never throws — it exits 1 from emitResult inside runCli.
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 2;
  });
}
