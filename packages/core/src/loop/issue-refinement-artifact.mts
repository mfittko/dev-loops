/**
 * Deterministic issue refinement-artifact detection.
 *
 * The authoritative refined-issue artifact is the semantic AC→DoD mapping
 * MATRIX (a criterion and evidence table, with a Slice column on a multi-slice issue, mapping each acceptance-criterion outcome to its
 * required completion evidence) plus an explicit Non-goals section — or a
 * linked refinement doc that is a complete artifact on its own (the doc carries
 * the matrix). Interactive issue-side AC/DoD checklists are NOT a substitute
 * for the matrix; the PR carries the derived self-contained list-form
 * checklists (`derivePrChecklistsFromIssueMatrix`; the PR body is validated by
 * `validateTrackerBackedPrBodySpec`, never this predicate).
 *
 * Detection validates the structural PRESENCE and SHAPE of the mapping table,
 * not its semantic truthfulness (a reviewer responsibility). A matrix that is
 * absent, empty, malformed, or identifier-only fails closed with the matching
 * finding (`missing_ac_dod_matrix`, `malformed_ac_dod_matrix`,
 * `missing_explicit_non_goals`, or `missing_refinement_artifact`). A body
 * carrying only checklists and no matrix fails closed and is re-grilled; no
 * compatibility alias is retained.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { extractSection, stepFence, stripFencedCode, unfencedLines } from "./markdown-sections.mts";
import {
  SPEC_CHANGED_SINCE_GRILL_REASON,
  detectGrillProvenance,
  detectSpecChangedSinceGrill,
  fetchSpecChangeFacts,
  normalizeGrillSnapshot,
  readSimplicityReview,
} from "./refinement-grill-state.mts";

interface Section {
  level: number;
  name: string;
  line: number;
  bodyLines: string[];
}

interface ChecklistItem {
  text: string;
  checked: boolean | null;
}

interface MatrixTable {
  heading: string | null;
  headerCells: string[];
  rows: string[][];
  start: number;
  end: number;
}

type MatrixColumns = { criterionCol: number; evidenceCol: number; sliceCol: number }
  & ({ typed: true; typeCol: number } | { typed?: undefined; typeCol?: undefined });

interface MatrixRow {
  criterion: string;
  evidence: string;
  rowNumber: number;
  slice?: string;
}

interface Matrix {
  found: boolean;
  valid: boolean;
  rowCount: number;
  rows: MatrixRow[];
  reason: string;
}

interface SliceRef {
  keyword: string;
  sliceId: string;
}

interface LinkedDoc {
  found: boolean;
  path: string | null;
  reason: string;
  resolves?: boolean;
}

type SpecFamily = "acceptanceCriteria" | "definitionOfDone" | "nonGoals";

type EnqueueDecision = { action: "enqueue" } | { action: "block" | "divert"; reason: string; missing: string[] };

/**
 * This module owns:
 * - canonical section-name matching for AC / DoD blocks
 * - bullet-item extraction (checklist `- [ ]`/`- [x]` and top-level `- ` bullets)
 * - linked-refinement-doc detection from issue body
 *
 * It deliberately does NOT:
 * - auto-generate ACs from prose
 * - mutate GitHub state
 * - re-implement the issue<->PR linkage detection (callers own that)
 */

export const REFINEMENT_SOURCE = Object.freeze({
  ISSUE_BODY_MATRIX: "issue-body-matrix",
  LINKED_DOC: "linked-doc",
  MISSING: "missing",
});

const REFINEMENT_ARTIFACT_FINDING = "missing_refinement_artifact";

// REFINEMENT_ARTIFACT_SOURCES: the shape of a COMPLETE refinement artifact,
// not a menu where any one entry suffices. A linked refinement doc
// remains a complete artifact on its own.
export const REFINEMENT_ARTIFACT_SOURCES = Object.freeze([
  "AC→DoD mapping matrix (a criterion and evidence table, with a Slice column on a multi-slice issue)",
  "explicit Non-goals section",
  "linked refinement doc",
]);

/**
 * Finding: refinement artifact present but no explicit Non-goals section.
 * Mirrors the PR-path code (`PR_BODY_SPEC_NARRATIVE_SECTIONS.non_goals.code`)
 * so both spec surfaces name the missing invariant identically.
 */
export const MISSING_EXPLICIT_NON_GOALS_FINDING = "missing_explicit_non_goals";

/**
 * Finding: refinement content present but NO authoritative AC→DoD mapping
 * matrix table. The mapping table is the authoritative issue artifact;
 * issue-side checklists are not a substitute. Fails closed so the issue is
 * re-grilled to add the matrix.
 */
export const MISSING_AC_DOD_MATRIX_FINDING = "missing_ac_dod_matrix";

/**
 * Finding: an AC→DoD mapping table is present but empty (header/separator only)
 * or identifier-only/tautological (cells such as `AC1 → D1` with no concrete
 * criterion or evidence prose). Structural shape validation only — semantic
 * truthfulness stays a reviewer responsibility.
 */
export const MALFORMED_AC_DOD_MATRIX_FINDING = "malformed_ac_dod_matrix";

/**
 * Canonical list of section headings that satisfy the refinement check.
 * Matching is case-insensitive and tolerates trailing/leading whitespace.
 * The two-element minimum keeps the contract explicit:
 *   - one AC section (Acceptance criteria)
 *   - one DoD-style section (DoD or Definition of Done)
 */
const ACCEPTANCE_SECTION_PATTERNS = Object.freeze([
  // Index 0 is the exact-canonical ANCHOR (`^acceptance criteria\b`); the rest
  // are aliases. A decorated-variant canonical heading (`## Acceptance criteria
  // (v2)`) still lands in the exact bucket rather than matching no pattern. The
  // anchor stays distinct from the `/^ac\b/` alias, so a spelled-out canonical
  // heading always outranks an abbreviation-shaped alias heading.
  /^acceptance criteria\b.*$/i,
  /^ac\b.*$/i,
]);

const DOD_SECTION_PATTERNS = Object.freeze([
  // Same anchor-family widening as the AC family. A decorated-variant alias
  // heading (`## DoD (v2)`) must land in the alias bucket, not in no bucket: a
  // `$`-anchored alias silently disarms the PR-side DoD read and false-blocks
  // the issue side.
  /^definition of done\b.*$/i,
  /^dod\b.*$/i,
  /^done\b.*$/i,
]);

/**
 * Normalize a heading name before section-pattern matching. Strip
 * harmless decoration once, at the parse boundary, so decorated canonical
 * headings (`## **Acceptance criteria**`, `## Acceptance criteria:`) still
 * match their pattern family instead of silently disarming the AC/DoD reads.
 * Exact-vs-alias precedence stays intact: a normalized `Acceptance criteria`
 * still matches the exact pattern, a decorated alias still matches its alias
 * family. Strips surrounding emphasis/backtick runs (bold and single-char
 * italic), trailing `:`, closing ATX `#`, and surrounding whitespace.
 * NOT touched: interior text, and leading `#` (never reaches `match[2]`).
 */
function normalizeHeadingName(name: string) {
  if (typeof name !== "string") return name;
  return name
    // trailing decoration first: closing `##` ATX-style, colons, whitespace
    .replace(/\s*:*\s*$/u, "")
    .replace(/\s*#+\s*$/u, "")
    // surrounding emphasis/backtick runs (any length, must pair; a run may be
    // single-char italic `*`/`_` as well as bold `**`/`__`)
    .replace(/^[*_`]+/u, "")
    .replace(/[*_`]+$/u, "")
    .trim();
}

// Exact canonical headings (pattern index 0 in each family) must outrank loose
// aliases (`/^ac\b/`, `/^dod\b/`) so a matrix-shaped heading (`## AC/DoD
// matrix`) can never hijack the canonical section read. Index 0 is the exact
// canonical match, the rest are aliases.
const EXACT_PATTERN_INDEX = 0;

/**
 * Resolve the section matching a heading-pattern family with exact-first
 * precedence: the first EXACT canonical match (index 0) wins over any
 * earlier alias-only match. Falls back to the first alias match, else null.
 */
function findSectionByPatterns(sections: Section[], patterns: readonly RegExp[]) {
  return findAllSectionsByPatterns(sections, patterns)[0] ?? null;
}

/**
 * Collect ALL sections matching a heading-pattern family, exact-first ordered.
 * Shares `findSectionByPatterns`'s precedence semantics so single-section and
 * union consumers (PR-body unchecked-box extraction) cannot drift.
 */
function findAllSectionsByPatterns(sections: Section[], patterns: readonly RegExp[]) {
  const exact = patterns[EXACT_PATTERN_INDEX];
  const exactMatches: Section[] = [];
  const aliasMatches: Section[] = [];
  for (const section of sections) {
    if (exact.test(section.name)) {
      exactMatches.push(section);
    } else {
      for (let i = 1; i < patterns.length; i += 1) {
        if (patterns[i].test(section.name)) {
          aliasMatches.push(section);
          break;
        }
      }
    }
  }
  return [...exactMatches, ...aliasMatches];
}

/**
 * Flatten a section into a body string that extends past `###` sub-headings
 * by joining the section and every following DEEPER-level section up to the
 * next same-or-shallower heading, so nested checklist items stay visible to
 * consumers that must see ALL of a canonical section's boxes. The optional
 * `skip(index)` predicate drops a matching deeper section and its deeper
 * descendants; the walk then continues.
 */
function flattenSectionDeep(sections: Section[], startIndex: number, skip: (index: number) => boolean = () => false) {
  const start = sections[startIndex];
  // Anti-spoof: the raw sub-heading NAME is NEVER re-injected into the text the
  // checklist parser re-parses. A fence-opening name (`### ``` `) would corrupt
  // fence state and eat real boxes (fail-open); a checkbox-shaped name
  // (`### - [ ] fake`) would count as a phantom unchecked item (fail-closed).
  // Only already-classified bodyLines are joined; real boxes under sub-headings
  // stay visible because their bodyLines still join normally.
  const parts = [start.bodyLines.join("\n")];
  let skipLevel = Infinity;
  for (let i = startIndex + 1; i < sections.length; i += 1) {
    const { level } = sections[i];
    if (level <= start.level) break;
    if (level <= skipLevel) skipLevel = skip(i) ? level : Infinity;
    if (skipLevel !== Infinity) continue;
    parts.push(sections[i].bodyLines.join("\n"));
  }
  return parts.join("\n");
}

/**
 * Extract `## ...` heading boundaries from a Markdown body.
 * Returns a sorted array of { level, name, bodyLines } records.
 *
 * Headings inside a fenced code span (``` or ~~~) are NOT treated as headings —
 * otherwise a body could spoof the refinement/spec gate with real-looking
 * headings that carry no real spec (gate integrity).
 */
export function parseMarkdownSections(body: unknown): Section[] {
  if (typeof body !== "string" || body.length === 0) {
    return [];
  }

  const lines = body.split(/\r?\n/u);
  const sections: Section[] = [];
  let current: Section | null = null;
  let fence = null;

  for (const [index, line] of lines.entries()) {
    const step = stepFence(fence, line);
    fence = step.fence;
    if (step.insideFence) {
      if (current) current.bodyLines.push(line);
      continue;
    }
    const match = /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (match) {
      if (current) {
        sections.push(current);
      }
      current = {
        level: match[1].length,
        // Normalize the captured name so decorated canonical headings
        // (`## **Acceptance criteria**`) match the section patterns. The raw
        // form is never re-parsed as body text, so it is not retained.
        name: normalizeHeadingName(match[2]),
        // 0-based heading line; the body is the next bodyLines.length lines.
        line: index,
        bodyLines: [],
      };
      continue;
    }
    if (current) {
      current.bodyLines.push(line);
    }
  }

  if (current) {
    sections.push(current);
  }

  return sections;
}


/**
 * Parse bullet/checkbox items from a section body into item states. A checkbox
 * item — any GFM/CommonMark task-list marker (`-`/`*`/`+` bullets, ordered
 * `N.`/`N)`, blockquote-nested `> - [ ]`; marker grammar as in
 * CHECKBOX_ROW_RE) — becomes `{ text, checked }`, where `checked`
 * is true only for a ticked `[x]`/`[X]` marker read from the captured marker
 * group, never a whole-line re-test. A top-level plain bullet (`- text`, dash
 * at column 0) becomes `{ text, checked: null }` — it has no checkbox. Empty
 * placeholders (`- [ ]` with no text) are skipped. Code-fenced lines are
 * skipped (same fence logic as parseMarkdownSections) so a body cannot spoof
 * the AC/DoD gate with code-fenced checkboxes.
 *
 * Shared by `extractChecklistItems` and `extractUncheckedChecklistItems` so the
 * two never drift on what counts as an item or on the checkbox-state read.
 * Only called on an already-recognized AC/DoD section, so counting
 * plain bullets never affects prose sections.
 */
function parseChecklistItems(sectionBody: unknown) {
  if (typeof sectionBody !== "string" || sectionBody.length === 0) {
    return [];
  }

  const items: ChecklistItem[] = [];

  for (const line of unfencedLines(sectionBody.split(/\r?\n/u))) {
    // Checklist item: GFM/CommonMark task-list markers (`-`/`*`/`+` bullets,
    // ordered `N.`/`N)`, blockquote-nested `> - [ ]`) — marker grammar as in
    // CHECKBOX_ROW_RE (this file); the gate parser keeps its own `.+?` label
    // group. Push only when the line carries text, so
    // empty placeholders are skipped. The tick state comes from the CAPTURED
    // marker group, never a second whole-line re-test: an unanchored
    // `/\[[xX]\]/.test(line)` would read an unchecked box whose label merely
    // mentions `[x]` (`- [ ] verify [x] flags`) as checked, a fail-open the
    // marker-anchored read cannot produce.
    const checkboxMatch =
      /^\s*(?:>|\s)*(?:[-*+]|\d+[.)])\s+\[([ xX])\](?:\s+(.+?))?\s*$/u.exec(line);
    if (checkboxMatch) {
      const text = (checkboxMatch[2] ?? "").trim();
      if (text.length > 0) {
        // `checked` is true only for a ticked marker (`[x]`/`[X]`); a space
        // marker (`[ ]`) is false — regardless of what the label text says.
        // A plain bullet has no checkbox, so it stays `null` below — it is
        // neither ticked nor unticked and does not count as an unticked AC.
        items.push({ text, checked: checkboxMatch[1] !== " " });
      }
      continue;
    }
    // Top-level plain bullet: dash at column 0, space required (so `---`
    // horizontal rules and `-x` do not match; indented sub-bullets do not).
    const bulletMatch = /^-\s+(.+?)\s*$/u.exec(line);
    if (bulletMatch) {
      const text = bulletMatch[1].trim();
      if (text.length > 0) {
        items.push({ text, checked: null });
      }
    }
  }

  return items;
}

/**
 * Extract bullet items from a section body. Counts both `- [ ]`/`- [x]`
 * checklist items and top-level plain `- ` bullets. Empty checkbox placeholders
 * are skipped. Returns the trimmed item text for each matching line; the
 * checkbox state is not preserved (use `extractUncheckedChecklistItems` for
 * that). Thin wrapper over `parseChecklistItems` so the text-only contract
 * stays byte-identical to its original shape.
 */
export function extractChecklistItems(sectionBody: unknown) {
  return parseChecklistItems(sectionBody).map((item) => item.text);
}

/**
 * Extract the text of UNCHECKED checkbox items (`- [ ]`) from a section body.
 * A ticked box (`- [x]`/`- [X]`) and a plain bullet (no checkbox) are both
 * excluded — only an actual unticked checkbox is an "unticked AC item"
 * (ACCEPT-CRITERIA-VERIFY-AND-REFLECT). Empty placeholders are skipped.
 * Thin wrapper over `parseChecklistItems` so the unticked read never drifts
 * from `extractChecklistItems` on what counts as a checklist item.
 */
export function extractUncheckedChecklistItems(sectionBody: unknown) {
  return parseChecklistItems(sectionBody)
    .filter((item) => item.checked === false)
    .map((item) => item.text);
}

// ---------------------------------------------------------------------------
// AC→DoD mapping matrix detection
// ---------------------------------------------------------------------------
// The authoritative refined-issue artifact is a semantic AC→DoD mapping table:
// a GFM pipe table whose rows map each acceptance-criterion outcome to its
// required completion evidence. This is the "matrix on the issue" half of
// "matrix on the issue, checklist on the PR". Detection validates the table's
// PRESENCE and SHAPE only — its semantic truthfulness stays a reviewer duty.

// Heading families that name the mapping-matrix section. A qualifying table
// under one of these headings is treated as the matrix even when its column
// headers do not name criterion/evidence explicitly.
const MATRIX_SECTION_PATTERNS = Object.freeze([
  /\bac\b.*\bdod\b.*\b(matrix|mapping|map)\b/i,
  /\b(acceptance|criteri\w*)\b.*\b(matrix|mapping|map)\b/i,
  /\bmapping (matrix|table)\b/i,
  /\bac\s*(?:\/|→|->|to)\s*dod\b/i,
]);

// Header column families: col0 names the criterion side, col1 the evidence
// side. Recognizes an unheaded but clearly criterion→evidence table anywhere in
// the body. Kept STRONG on purpose: a generic status table like
// `| Outcome | Done |` must NOT be mistaken for the refinement matrix — only
// headers naming acceptance criteria AND completion evidence / DoD qualify
// without a matrix heading. A matrix under a weaker header still qualifies via
// its `## AC / DoD matrix` heading (MATRIX_SECTION_PATTERNS).
const MATRIX_CRITERION_HEADER = /\b(criteri\w*|acceptance|ac)\b/i;
const MATRIX_EVIDENCE_HEADER = /\b(evidence|dod|definition of done)\b/i;

const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/u;

/** Split one GFM table row into trimmed cell strings (drops leading/trailing pipes). */
function splitTableRow(line: string) {
  const s = line.trim();
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (s[i] === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += s[i];
    }
  }
  // A trailing unescaped pipe leaves `cur` empty; an escaped one leaves it non-empty.
  if (cur !== "" || !s.endsWith("|")) cells.push(cur);
  if (s.startsWith("|")) cells.shift();
  return cells.map((c) => c.trim());
}

/**
 * Count real prose words in a matrix cell: runs of >=3 letters that are not the
 * `dod` identifier token. Bare identifiers (`AC1`, `D1`, `DoD`), arrows, and
 * digits contribute nothing, so a tautological/identifier-only cell scores 0.
 */
function cellProseWordCount(cell: unknown) {
  if (typeof cell !== "string") return 0;
  const stripped = cell.replace(/[*_`]+/gu, " ");
  const runs = stripped.match(/[A-Za-z]{3,}/gu) ?? [];
  return runs.filter((w) => w.toLowerCase() !== "dod").length;
}

// A matrix data row is semantic when BOTH mapped cells carry at least one real
// prose word. This rejects identifier-only/tautological rows (`AC1 | D1`,
// `AC1 → D1`, `DoD`, empty cells) WITHOUT false-rejecting a terse-but-real
// mapping (`Feature works | Regression test added`). The threshold is
// deliberately >=1, not >=2: reject bare identifiers, do not mandate a minimum
// verbosity.
function rowIsSemantic(criterion: string, evidence: string) {
  return cellProseWordCount(criterion) >= 1 && cellProseWordCount(evidence) >= 1;
}

/**
 * Resolve which columns hold the criterion and evidence by HEADER NAME, so a
 * leading index column (`#`, `No`, `Idx`, empty, …) shifts the mapped columns
 * off positions 0/1 without breaking detection. Returns `{ criterionCol,
 * evidenceCol }` when both header families are named in distinct columns; a
 * typed matrix (`Item`, `Type (AC/DoD/Non-goal)`, `Evidence`) also returns
 * `typed: true` and `typeCol`.
 * Falls back to positions 0/1 for a matrix-heading table whose columns are not
 * explicitly named (the pre-index-aware behavior); returns null otherwise.
 */
function resolveMatrixColumns(headerCells: string[], underHeading: boolean): MatrixColumns | null {
  const criterionCol = headerCells.findIndex((h) => MATRIX_CRITERION_HEADER.test(h ?? ""));
  const evidenceCol = headerCells.findIndex((h) => MATRIX_EVIDENCE_HEADER.test(h ?? ""));
  // The optional `Slice` column names the slices that own each row; an empty cell is a whole-issue row.
  const sliceCol = headerCells.findIndex((h) => /^slice$/iu.test(h ?? ""));
  // The typed shape (`Item`, `Type (AC/DoD/Non-goal)`, `Evidence`) names one `Type` column that matches both header families, so read it by name.
  const typeCol = underHeading ? headerCells.findIndex((h) => /^type\b/iu.test(h ?? "")) : -1;
  const itemCol = headerCells.findIndex((h) => /^item$/iu.test(h ?? ""));
  if (typeCol >= 0 && itemCol >= 0) {
    const typedEvidenceCol = headerCells.findIndex((h) => !/^type\b/iu.test(h ?? "") && MATRIX_EVIDENCE_HEADER.test(h ?? ""));
    return { typed: true, criterionCol: itemCol, evidenceCol: typedEvidenceCol, typeCol, sliceCol };
  }
  if (criterionCol >= 0 && evidenceCol >= 0 && criterionCol !== evidenceCol) {
    return { criterionCol, evidenceCol, sliceCol };
  }
  if (underHeading) {
    // The positions skip the Slice column the grill writes first.
    const [positionalCriterion, positionalEvidence] = headerCells.map((_, i) => i).filter((i) => i !== sliceCol);
    return { criterionCol: positionalCriterion ?? 0, evidenceCol: positionalEvidence ?? 1, sliceCol };
  }
  return null;
}

/**
 * Parse every GFM pipe table in a Markdown body (skipping fenced code spans via
 * the shared `stepFence`). Returns an array of
 * `{ heading, headerCells, rows, start, end }` where `rows` is the list of data
 * rows (each an array of trimmed cell strings) and `start`/`end` are the table's
 * line indexes (end exclusive). A table is a header line containing `|`,
 * a delimiter row (`|---|---|`), and >=0 data rows.
 */
function parseMarkdownTables(body: unknown): MatrixTable[] {
  if (typeof body !== "string" || body.length === 0) return [];
  const lines = body.split(/\r?\n/u);
  const tables: MatrixTable[] = [];
  let fence = null;
  let heading: string | null = null;
  let i = 0;
  while (i < lines.length) {
    const step = stepFence(fence, lines[i]);
    fence = step.fence;
    if (step.insideFence) {
      i += 1;
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/u.exec(lines[i]);
    if (headingMatch) {
      heading = normalizeHeadingName(headingMatch[2]);
      i += 1;
      continue;
    }
    const header = lines[i];
    const delim = lines[i + 1];
    if (header.includes("|") && typeof delim === "string" && TABLE_DELIMITER_RE.test(delim)) {
      const headerCells = splitTableRow(header);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length) {
        const rowStep = stepFence(fence, lines[j]);
        // A table ends at the first non-fence line without a pipe, or a heading.
        if (rowStep.insideFence) break;
        if (!lines[j].includes("|") || /^#{1,6}\s+/u.test(lines[j])) break;
        rows.push(splitTableRow(lines[j]));
        j += 1;
      }
      tables.push({ heading, headerCells, rows, start: i, end: j });
      i = j;
      continue;
    }
    i += 1;
  }
  return tables;
}

/** The tables of a body that qualify as an AC→DoD matrix, each with its mapped columns. */
function findMatrixTables(body: unknown) {
  const candidates: Array<MatrixTable & MatrixColumns> = [];
  for (const t of parseMarkdownTables(body)) {
    if (!Array.isArray(t.headerCells) || t.headerCells.length < 2) continue;
    const underHeading = typeof t.heading === "string" &&
      // `!`: the typeof check above proved the heading.
      MATRIX_SECTION_PATTERNS.some((p) => p.test(t.heading!));
    const cols = resolveMatrixColumns(t.headerCells, underHeading);
    if (cols) candidates.push({ ...t, ...cols });
  }
  return candidates;
}

/**
 * Detect the authoritative AC→DoD mapping matrix in an issue body.
 *
 * A qualifying table has >=2 columns and EITHER sits under a matrix-named
 * heading ({@link MATRIX_SECTION_PATTERNS}) OR names criterion/evidence-like
 * columns in its header. The matrix is VALID when it carries at least one
 * SEMANTIC data row (both mapped cells carry real prose — see
 * {@link rowIsSemantic}); a header/separator-only table (no data rows) or a
 * table whose rows are all identifier-only/tautological (`AC1 → D1`) is
 * malformed. A typed matrix (`Item`, `Type (AC/DoD/Non-goal)`, `Evidence`) keeps
 * a row when its Item cell carries a prose word and its Type is `AC` (evidence
 * may be empty) or `DoD` (criterion is empty); every other Type is dropped.
 *
 * @param {string} [body]
 * A matrix with a `Slice` column also returns each row's `slice` cell ("" for a whole-issue row).
 *
 * @returns {{ found: boolean, valid: boolean, rowCount: number, rows: { criterion: string, evidence: string, rowNumber: number, slice?: string }[], reason: string }}
 */
export function detectAcDodMatrix(body: unknown = ""): Matrix {
  const candidates = findMatrixTables(body);
  if (candidates.length === 0) {
    return { found: false, valid: false, rowCount: 0, rows: [], reason: "No AC→DoD mapping matrix table found." };
  }
  // Prefer the first candidate that has >=1 semantic row; otherwise report the
  // first candidate as malformed.
  for (const table of candidates) {
    const { criterionCol, evidenceCol } = table;
    const minCells = Math.max(criterionCol, table.typed ? table.typeCol : evidenceCol) + 1;
    const semanticRows: MatrixRow[] = [];
    for (const [rowIndex, cells] of table.rows.entries()) {
      if (cells.length < minCells) continue;
      let criterion = cells[criterionCol] ?? "";
      let evidence = evidenceCol >= 0 ? cells[evidenceCol] ?? "" : "";
      if (table.typed) {
        // An AC row keeps its prose evidence, a DoD row is a completion item, any other type is dropped.
        const type = (cells[table.typeCol] ?? "").replace(/[*_`]/gu, "").trim().toLowerCase();
        if (cellProseWordCount(criterion) < 1) continue;
        if (type === "ac") evidence = cellProseWordCount(evidence) >= 1 ? evidence : "";
        else if (type === "dod") [criterion, evidence] = ["", criterion];
        else continue;
      } else if (!rowIsSemantic(criterion, evidence)) continue;
      semanticRows.push({ criterion, evidence, rowNumber: rowIndex + 1, ...(table.sliceCol >= 0 ? { slice: cells[table.sliceCol] ?? "" } : {}) });
    }
    if (semanticRows.length > 0) {
      return {
        found: true,
        valid: true,
        rowCount: semanticRows.length,
        rows: semanticRows,
        reason: `Found an AC→DoD mapping matrix with ${semanticRows.length} semantic row(s).`,
      };
    }
  }
  const dataRowCount = candidates[0].rows.length;
  return {
    found: true,
    valid: false,
    rowCount: 0,
    rows: [],
    reason: dataRowCount === 0
      ? "AC→DoD mapping matrix table is empty (header/separator only, no data rows)."
      : "AC→DoD mapping matrix table is identifier-only/tautological (no row maps a concrete criterion to concrete completion evidence).",
  };
}

// A gate outcome ("draft_gate and pre_approval_gate pass on the final head") or
// a merge outcome ("merge only on a full gate pass") can only become true after
// the gate that checks the PR-body boxes has already run, so as a checkbox it
// would block that gate forever.
// ponytail: keyword heuristic. The item is split on ";" and every
// clause must be, as a whole, either "<named gate>[ and <named gate>] [both]
// pass/is clean [on|at [the] [final|current|latest|pushed] head]" or "[the]
// [PR] merge [happens]|is merged only on|after [a|the] [full|clean] gate
// pass|<named gate> [pass]" (both anchored). A merge-condition phrase
// (MERGE_CONDITION_RE, unanchored) in any one clause makes the whole item an
// outcome. A gate named inside a
// longer behavioral sentence, or a head phrase followed by any further clause,
// never matches the anchored forms (fail closed: the item
// stays a checkbox). It misses
// paraphrases such as "approval succeeds", "the gates pass" (no named gate) or
// "the PR is merged after a full gate pass" (no "only"). Upgrade path: an explicit
// gate-outcome marker in the issue matrix instead of text matching.
const GATE_OUTCOME_RE = /^\s*(?:the\s+|both\s+)?`?(?:draft_gate|pre_approval_gate)`?(?:\s*(?:,|and|or)\s*`?(?:draft_gate|pre_approval_gate)`?)*\s+(?:both\s+)?(?:pass(?:es|ed)?|succeeds?|(?:is|are|stays?|closes?)\s+clean)(?:\s+(?:on|at)\s+(?:the\s+)?(?:(?:final|current|latest|pushed)\s+)?head)?\.?\s*$/i;
const MERGE_OUTCOME_RE = /^\s*(?:the\s+)?(?:PR\s+)?(?:merges?\s+(?:happens\s+)?|is\s+merged\s+)only\s+(?:on|after)\s+(?:an?\s+|the\s+)?(?:(?:full|clean)\s+)?(?:gate\s+pass|`?(?:draft_gate|pre_approval_gate)`?(?:\s+pass)?)\.?\s*$/i;
// A clause that holds either phrase is a merge condition only the operator's merge-time approval or the gate verdict satisfies.
const MERGE_CONDITION_RE = /operator['’]s size approval|gate evidence at the final head/i;

/**
 * True when a matrix item's satisfaction depends on a gate or merge being
 * evaluated. A row that only names a gate while describing tool behavior is
 * not a gate outcome.
 *
 * @param {string} item
 * @returns {boolean}
 */
export function isGateOutcomeItem(item: unknown) {
  const clauses = String(item).split(";").filter((clause) => clause.trim() !== "");
  // A merge-condition phrase in any clause makes the whole item an outcome; the gate forms must match every clause.
  return clauses.some((clause) => MERGE_CONDITION_RE.test(clause))
    || (clauses.length > 0 && clauses.every((clause) => GATE_OUTCOME_RE.test(clause) || MERGE_OUTCOME_RE.test(clause)));
}

const sliceRefusal = (message: string) => Object.assign(new Error(`derivePrChecklistsFromIssueMatrix: ${message}`), { code: "SLICE_UNRESOLVED" });

// The rows a PR renders: no Slice column or no slice line renders every row; a slice PR renders its own rows, and a closing PR also the whole-issue rows.
function selectSliceRows(rows: MatrixRow[], slice: SliceRef | null) {
  // A `pr-<digits>` id is the deferral release's slice id, never a Slice cell.
  if (!slice || /^pr-\d+$/u.test(slice.sliceId)) return rows;
  const hasColumn = rows.some((r) => "slice" in r);
  if (!hasColumn) {
    if (slice.keyword === "Refs") throw sliceRefusal(`the PR names slice "${slice.sliceId}" but the issue matrix has no Slice column`);
    return rows;
  }
  const names = (r: MatrixRow) => (r.slice ?? "").split(",").some((id) => id.trim() === slice.sliceId);
  const own = rows.filter(names);
  if (own.length === 0) throw sliceRefusal(`no Slice cell of the issue matrix names slice "${slice.sliceId}"`);
  return slice.keyword === "Closes" ? rows.filter((r) => names(r) || r.slice === "") : own;
}

const checklistSection = (heading: string, items: string[], ticked = new Set<string>()) =>
  `## ${heading}\n\n${items.map((t) => `- [${ticked.has(t) ? "x" : " "}] ${t}`).join("\n")}\n`;
const outcomeProse = (gateOutcomes: string[]) => gateOutcomes.length > 0
  ? `\nGate and merge outcomes are not checkboxes; the gates and merge-pr enforce them: ${gateOutcomes.map((t) => t.replace(/[.;]+$/, "")).join("; ")}.\n`
  : "";

/**
 * Project an issue's AC→DoD mapping matrix into self-contained list-form PR
 * checklists: the PR carries list-form Acceptance criteria and
 * Definition of done checkboxes derived from the matrix — never a matrix/table,
 * never checkboxes inside table cells. Gate and merge outcomes
 * ({@link isGateOutcomeItem}) are never checkboxes: they are returned in
 * `gateOutcomes` and rendered as a prose paragraph stating that the gates and
 * merge-pr enforce them. Accepts a pre-parsed `matrix` (from
 * {@link detectAcDodMatrix}) or a raw `body` to parse. A row moves to the
 * outcome prose whole when either of its cells is an outcome. An optional
 * `slice` (the {@link extractSliceRef} result of the PR body) selects the rows
 * of the PR's slice; a `Refs` slice that no `Slice` cell names throws
 * `SLICE_UNRESOLVED`. Fails closed on a missing/malformed matrix rather than
 * emitting empty checklists.
 *
 * @param {{ matrix?: ReturnType<typeof detectAcDodMatrix>, body?: string, slice?: { keyword: string, sliceId: string } | null }} input
 * @returns {{ acChecklist: string[], dodChecklist: string[], gateOutcomes: string[], markdown: string }}
 */
export function derivePrChecklistsFromIssueMatrix({ matrix = null, body = "", slice = null }: { matrix?: Matrix | null; body?: unknown; slice?: SliceRef | null } = {}) {
  const m = matrix ?? detectAcDodMatrix(body);
  if (!m || !m.found || !m.valid || !Array.isArray(m.rows) || m.rows.length === 0) {
    throw Object.assign(
      new Error(`derivePrChecklistsFromIssueMatrix: ${m?.reason ?? "no valid AC→DoD mapping matrix to project"}`),
      { code: "MALFORMED_MATRIX_SOURCE" },
    );
  }
  const dedupe = (items: string[]) => [...new Set(items.map((s) => s.trim()).filter((s) => s.length > 0))];
  const rows = selectSliceRows(m.rows, slice);
  const isOutcomeRow = (r: MatrixRow) => isGateOutcomeItem(r.criterion) || isGateOutcomeItem(r.evidence);
  const acChecklist = dedupe(rows.filter((r) => !isOutcomeRow(r)).map((r) => r.criterion));
  const dodChecklist = dedupe(rows.filter((r) => !isOutcomeRow(r)).map((r) => r.evidence));
  const gateOutcomes = dedupe(rows.filter(isOutcomeRow).flatMap((r) => [r.criterion, r.evidence]));
  if (acChecklist.length === 0 || dodChecklist.length === 0) {
    throw Object.assign(
      new Error("derivePrChecklistsFromIssueMatrix: every Acceptance criteria or Definition of done item is a gate or merge outcome, so a checklist would be empty"),
      { code: "MALFORMED_MATRIX_SOURCE" },
    );
  }
  const markdown = `${checklistSection("Acceptance criteria", acChecklist)}\n${checklistSection("Definition of done", dodChecklist)}${outcomeProse(gateOutcomes)}`;
  return { acChecklist, dodChecklist, gateOutcomes, markdown };
}

const MERGE_CONDITIONS_LINE_RE = /^Merge conditions, outside the checklist:.*$/mu;

// Replace the section a pattern family names with `text`, or append `text` when the body has none. The old section runs to the next heading of the same or a shallower level.
function replaceOrAppendSection(body: string, patterns: readonly RegExp[], text: string) {
  const lines = body.split(/\r?\n/u);
  const sections = parseMarkdownSections(body);
  const index = findSpecSectionIndex(sections, patterns);
  if (index === -1) return `${body.trimEnd()}\n\n${text.trimEnd()}\n`;
  const next = sections.slice(index + 1).find((s) => s.level <= sections[index].level);
  const end = next ? next.line : lines.length;
  // Keep what the render does not own: a closing or slice reference line, a spike marker, other prose.
  let afterDropped = false;
  const kept: string[] = [];
  for (const line of lines.slice(sections[index].line + 1, end)) {
    const isRow = /^\s*[-*+]\s/u.test(line) || CHECKBOX_ROW_RE.test(line);
    // An indented line right after a dropped row continues that row.
    const drop: boolean = isRow || (afterDropped && /^\s+\S/u.test(line)) || line.startsWith("Gate and merge outcomes are not checkboxes;");
    afterDropped = drop;
    // Keep one blank line between kept lines; the ends are trimmed below.
    if (!drop && (line.trim() !== "" || (kept.length > 0 && kept.at(-1) !== ""))) kept.push(line.trim() === "" ? "" : line);
  }
  while (kept.at(-1) === "") kept.pop();
  return [...lines.slice(0, sections[index].line), ...text.trimEnd().split("\n"), ...(kept.length > 0 ? ["", ...kept] : []), "", ...lines.slice(end)].join("\n");
}

/**
 * Render the `## Acceptance criteria` and `## Definition of done` sections of a PR body from the issue matrix,
 * with the issue's `Merge conditions, outside the checklist:` line, replacing or appending each. The PR's own
 * `[slice: <id>]` line selects the rows ({@link derivePrChecklistsFromIssueMatrix}). A label the PR body already
 * ticks stays ticked while the render still holds it. Pure; throws the derive errors.
 *
 * When `issue` is given, a slice line that names another issue is ignored: the PR renders as one without a slice line.
 *
 * @param {{ prBody: string, issueBody: string, issue?: number }} input
 * @returns {string}
 */
export function renderPrChecklistSections({ prBody, issueBody, issue }: { prBody: string; issueBody: string; issue?: number }) {
  const ref = extractSliceRef(prBody);
  const slice = issue === undefined || ref?.issue === Number(issue) ? ref : null;
  const { acChecklist, dodChecklist, gateOutcomes } = derivePrChecklistsFromIssueMatrix({ body: issueBody, slice });
  const sections = parseMarkdownSections(prBody);
  const ticked = (patterns: readonly RegExp[]) => {
    const section = sections[findSpecSectionIndex(sections, patterns)];
    return new Set(section ? parseChecklistItems(section.bodyLines.join("\n")).filter((item) => item.checked === true).map((item) => item.text) : []);
  };
  const mergeConditions = MERGE_CONDITIONS_LINE_RE.exec(issueBody)?.[0];
  const withoutMergeLine = prBody.split(/\r?\n/u).filter((line) => !MERGE_CONDITIONS_LINE_RE.test(line)).join("\n");
  const ac = checklistSection("Acceptance criteria", acChecklist, ticked(ACCEPTANCE_SECTION_PATTERNS));
  const dod = `${checklistSection("Definition of done", dodChecklist, ticked(DOD_SECTION_PATTERNS))}${outcomeProse(gateOutcomes)}${mergeConditions ? `\n${mergeConditions}\n` : ""}`;
  return replaceOrAppendSection(replaceOrAppendSection(withoutMergeLine, ACCEPTANCE_SECTION_PATTERNS, ac), DOD_SECTION_PATTERNS, dod);
}

/**
 * Detect a linked refinement doc path from the issue body.
 * Looks for explicit `tmp/refinement/<n>-plan.md` style paths and the
 * `## Refinement` / `## Plan` / `## Refinement doc` sections.
 */
export function detectLinkedRefinementDoc(body: unknown): LinkedDoc {

  if (typeof body !== "string" || body.length === 0) {
    return { found: false, path: null, reason: "empty-body" };
  }

  const pathMatch = /(?:^|\s|[`(\[<])(tmp\/refinement\/[A-Za-z0-9._/\-]+\.md)\b/u.exec(body);
  if (pathMatch) {
    // Containment guard: reject actual '..' path segments (not benign
    // double-dot filenames) so the new fs-probe wiring can never be used as a
    // filesystem existence oracle outside tmp/refinement
    // (e.g. `tmp/refinement/../../docs/some-existing.md`).
    if (pathMatch[1].split("/").some((segment) => segment === "..")) {
      return { found: false, path: null, reason: "path-escapes-refinement-dir" };
    }
    return { found: true, path: pathMatch[1], reason: "explicit-path" };
  }

  const sections = parseMarkdownSections(body);
  const refinementSection = findSectionByPatterns(sections, [
    /^refinement doc\s*$/i,
    /^refinement\s*$/i,
    /^plan doc\s*$/i,
    /^plan\s*$/i,
  ]);
  if (refinementSection) {
    const inlinePath = /(?:^|\s)(tmp\/refinement\/[^\s)`'"]+\.md)\b/u.exec(refinementSection.bodyLines.join("\n"));
    if (inlinePath) {
      // Containment guard: same segment-based '..' rejection as the
      // explicit-path branch.
      if (inlinePath[1].split("/").some((segment) => segment === "..")) {
        return { found: false, path: null, reason: "path-escapes-refinement-dir" };
      }
      return { found: true, path: inlinePath[1], reason: "refinement-section-path" };
    }
  }

  return { found: false, path: null, reason: "no-linked-doc" };
}

/**
 * Detect the refinement artifact on a parsed issue body.
 *
 * The floor is a valid AC→DoD mapping matrix (or a resolvable linked refinement
 * doc) AND an explicit, non-empty Non-goals section. A missing Non-goals
 * section fails closed with the distinct finding
 * `MISSING_EXPLICIT_NON_GOALS_FINDING`; its matcher is shared with
 * `validatePrBodySpec` so the two spec surfaces cannot drift. `hasACs` is true
 * only when the FULL check passes, so every `.hasACs` consumer fails closed with
 * no call-site change. `acItems`/`dodItems` stay populated for downstream
 * consumers: from the issue's own checklist sections when present, otherwise
 * projected from the matrix rows.
 *
 * `resolveLinkedDoc` (optional): a `(path) => boolean` callback verifying that a
 * linked `tmp/refinement/*.md` doc actually resolves (e.g. `existsSync`). A
 * linked doc satisfies the check only when this callback confirms it: when not
 * supplied the predicate stays pure/no-I/O, `linkedDoc` carries no `resolves`
 * field and the linked doc does not satisfy the check (other artifact sources
 * still count).
 *
 * @param {object} input
 * @param {string} [input.body]  Raw issue body Markdown.
 * @param {Function} [input.resolveLinkedDoc]  Optional `(path) => boolean` doc-resolution check.
 * @returns {{
 *   hasACs: boolean,
 *   hasNonGoals: boolean,
 *   source: string,
 *   acItems: string[],
 *   uncheckedAcItems: string[],
 *   dodItems: string[],
 *   sections: string[],
 *   linkedDoc: { found: boolean, path: string|null, reason: string, resolves?: boolean },
 *   matrix: { found: boolean, valid: boolean, rowCount: number, rows: { criterion: string, evidence: string }[], reason: string },
 *   reason: string,
 *   finding: string|null,
 * }}
 */
export function detectIssueRefinementArtifact({ body = "", resolveLinkedDoc = null }: { body?: string; resolveLinkedDoc?: ((path: string) => unknown) | null } = {}) {
  if (typeof body !== "string" || body.length === 0) {
    return {
      hasACs: false,
      hasNonGoals: false,
      source: REFINEMENT_SOURCE.MISSING,
      acItems: [],
      uncheckedAcItems: [],
      dodItems: [],
      sections: [],
      linkedDoc: { found: false, path: null, reason: "empty-body" },
      matrix: { found: false, valid: false, rowCount: 0, rows: [], reason: "empty-body" },
      reason: "Issue body is empty; no matrix/ACs/DoD/linked-doc can be detected.",
      finding: REFINEMENT_ARTIFACT_FINDING,
    };
  }

  const sections = parseMarkdownSections(body);
  const sectionNames = sections.map((s) => s.name);

  const acceptanceSection = sections[findAcceptedSectionIndex(sections, "acceptanceCriteria")];
  const dodSection = sections[findAcceptedSectionIndex(sections, "definitionOfDone")];

  // CONSUMER-CONTRACT BOUNDARY (intentional asymmetry): the issue-side
  // reads above are strict — ONE exact-first section, NO deep flattening —
  // while extractPrBodyUncheckedChecklistItems (PR side) unions ALL matching
  // sections and deep-flattens past ### sub-headings. The issue side is a
  // presence check of the refinement matrix: a checklist hidden entirely
  // under a ### sub-heading fails CLOSED (reported missing, the issue stays
  // parked for human refinement). The PR side enforces a hard gate over the
  // derived checklist: it must NEVER miss an unchecked box, so it fails open
  // on nothing — it unions and deep-flattens. Do not "unify" these reads: the
  // two failure directions are both deliberate (issue side = safe direction,
  // PR side = fail-closed gate).
  // Non-goals is read with sub-headings, unlike AC and DoD.

  const acItems = acceptanceSection ? extractChecklistItems(acceptanceSection.bodyLines.join("\n")) : [];
  // Unticked AC checkboxes (`- [ ]`) of the spec-of-record — the
  // ACCEPT-CRITERIA-VERIFY-AND-REFLECT precondition a clean pre_approval_gate
  // must refuse on. Only actual unticked checkboxes count; a ticked
  // box and a plain bullet (no checkbox) are both excluded.
  const uncheckedAcItems = acceptanceSection ? extractUncheckedChecklistItems(acceptanceSection.bodyLines.join("\n")) : [];
  const dodItems = dodSection ? extractChecklistItems(dodSection.bodyLines.join("\n")) : [];

  let linkedDoc = detectLinkedRefinementDoc(body);
  let linkedDocResolves = false;
  if (linkedDoc.found && typeof resolveLinkedDoc === "function") {
    // `!`: a found doc always has a path.
    linkedDocResolves = resolveLinkedDoc(linkedDoc.path!) === true;
    linkedDoc = { ...linkedDoc, resolves: linkedDocResolves };
  }

  // explicit Non-goals section required on a refined tracker-backed
  // issue body. A heading-only or fenced-only section does not count.
  const hasNonGoals = hasNonGoalsContent(body);

  // the authoritative issue artifact is the AC→DoD mapping MATRIX, not
  // duplicate interactive issue-side checklists. Detect its presence + shape.
  const matrix = detectAcDodMatrix(body);

  // Keep acItems/dodItems populated for downstream consumers (gate context,
  // coordination state) even when the issue carries only the matrix and no
  // interactive checklists: project the matrix rows into AC/DoD items.
  const effectiveAcItems = acItems.length > 0 ? acItems : matrix.rows.map((r) => r.criterion.trim()).filter(Boolean);
  const effectiveDodItems = dodItems.length > 0 ? dodItems : matrix.rows.map((r) => r.evidence.trim()).filter(Boolean);

  const base = {
    hasNonGoals,
    acItems,
    uncheckedAcItems,
    dodItems,
    sections: sectionNames,
    linkedDoc,
    matrix,
  };

  // A linked refinement doc remains a complete artifact on its own (the doc
  // carries the matrix). It still requires an explicit Non-goals section.
  if (linkedDocResolves) {
    if (!hasNonGoals) {
      return {
        ...base,
        hasACs: false,
        source: REFINEMENT_SOURCE.LINKED_DOC,
        reason:
          "Issue body links a refinement doc but has no explicit Non-goals section; " +
          "the tracker-backed refinement contract requires one (rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; " +
          "e.g. run the loop-grill synthesis). Refusing: the refinement check fails closed without an explicit Non-goals section.",
        finding: MISSING_EXPLICIT_NON_GOALS_FINDING,
      };
    }
    return {
      ...base,
      hasACs: true,
      source: REFINEMENT_SOURCE.LINKED_DOC,
      acItems: [],
      uncheckedAcItems: [],
      dodItems: [],
      reason: `Issue body links a refinement doc at ${linkedDoc.path}; treating that as the refinement artifact source.`,
      finding: null,
    };
  }

  // Matrix present but empty/malformed/identifier-only: fail closed.
  if (matrix.found && !matrix.valid) {
    return {
      ...base,
      hasACs: false,
      source: REFINEMENT_SOURCE.ISSUE_BODY_MATRIX,
      reason:
        `Issue body carries an AC→DoD mapping matrix but it is not a valid semantic mapping (${matrix.reason}); ` +
        "the refinement contract requires a real criterion→completion-evidence mapping " +
        "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run the loop-grill synthesis). " +
        "Refusing: the refinement check fails closed on a malformed/identifier-only matrix.",
      finding: MALFORMED_AC_DOD_MATRIX_FINDING,
    };
  }

  // Matrix present and valid: the refinement floor is the matrix + explicit
  // Non-goals. Interactive issue-side AC/DoD checklists are NOT required.
  if (matrix.found && matrix.valid) {
    if (!hasNonGoals) {
      return {
        ...base,
        hasACs: false,
        source: REFINEMENT_SOURCE.ISSUE_BODY_MATRIX,
        reason:
          "Issue body carries a valid AC→DoD mapping matrix but no explicit Non-goals section; " +
          "the tracker-backed refinement contract requires one (rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; " +
          "e.g. run the loop-grill synthesis). Refusing: the refinement check fails closed without an explicit Non-goals section.",
        finding: MISSING_EXPLICIT_NON_GOALS_FINDING,
      };
    }
    return {
      ...base,
      hasACs: true,
      source: REFINEMENT_SOURCE.ISSUE_BODY_MATRIX,
      acItems: effectiveAcItems,
      dodItems: effectiveDodItems,
      reason: `Found a valid AC→DoD mapping matrix with ${matrix.rowCount} semantic row(s) and an explicit Non-goals section.`,
      finding: null,
    };
  }

  // Matrix absent. If the body carries AC/DoD checklist content it is a
  // checklist-bearing issue missing the authoritative matrix during
  // migration: fail closed on the missing matrix so it is re-grilled. A body
  // with no matrix and no AC/DoD content (prose-only, or only a Non-goals
  // section / an unresolved linked-doc mention) stays the pre-existing
  // missing_refinement_artifact.
  if (acItems.length > 0 || dodItems.length > 0) {
    return {
      ...base,
      hasACs: false,
      source: REFINEMENT_SOURCE.MISSING,
      reason:
        "Issue body carries Acceptance criteria / Definition of done content but no authoritative AC→DoD mapping matrix table; " +
        "under matrix-on-issue/checklist-on-PR the mapping table is the authoritative issue artifact " +
        "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run the loop-grill synthesis). " +
        "Refusing: the refinement check fails closed without the mapping matrix.",
      finding: MISSING_AC_DOD_MATRIX_FINDING,
    };
  }

  return {
    ...base,
    hasACs: false,
    source: REFINEMENT_SOURCE.MISSING,
    acItems: [],
    uncheckedAcItems: [],
    dodItems: [],
    reason: "Issue body has no AC→DoD mapping matrix, no Acceptance criteria/DoD content, and no linked refinement doc.",
    finding: REFINEMENT_ARTIFACT_FINDING,
  };
}

/**
 * PR-body-as-spec invariant sections (lightweight path).
 *
 * When a lightweight session uses the PR description itself as the
 * spec-of-record (no committed phase/plan doc), the PR body must still carry
 * the same invariants a durable spec doc would. AC/DoD reuse the checklist
 * patterns above; these are the narrative sections not covered by those.
 * Key order = validation/report order. Each key maps to its distinct
 * `missing_*` code (mirrors `checkBaseSections` in _refine-helpers.mjs).
 */
export const PR_BODY_SPEC_NARRATIVE_SECTIONS = Object.freeze({
  objective: {
    code: "missing_objective",
    label: "Objective/why",
    patterns: [/^objective\b/iu, /^why\b/iu, /^goals?\b/iu, /^summary\b/iu, /^problem\b/iu],
  },
  in_scope: {
    code: "missing_in_scope",
    label: "In scope",
    patterns: [/^in[- ]?scope\b/iu, /^scope\b/iu],
  },
  non_goals: {
    code: "missing_explicit_non_goals",
    label: "Explicit non-goals",
    patterns: [/^non[- ]?goals\b/iu, /^explicit non[- ]?goals\b/iu, /^out of scope\b/iu],
  },
  open_questions: {
    code: "missing_open_questions",
    label: "Open questions/risks",
    patterns: [/^open questions\b/iu, /^risks?\b/iu, /^questions\b/iu],
  },
});

/**
 * GitHub's accepted closing-keyword issue references (close/closes/closed,
 * fix/fixes/fixed, resolve/resolves/resolved), case-insensitive, followed by
 * `#N` or the cross-repo `owner/repo#N` form. Required linkage on the PR body:
 * five lightweight PRs merged without this and none auto-closed their issue.
 */
export const CLOSING_ISSUE_REFERENCE_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/giu;

export function extractClosingIssueNumbers(body: string) {
  const text = stripFencesAndCodeSpans(body);
  const seen = new Set<number>();
  const numbers: number[] = [];
  for (const match of text.matchAll(CLOSING_ISSUE_REFERENCE_PATTERN)) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  }
  return numbers;
}

/** The body text GitHub scans for closing keywords: fenced blocks and inline code spans removed. */
export function stripFencesAndCodeSpans(body: string) {
  // Same fence-skip as sectionHasBody: a `Closes #N` line quoted inside a
  // ```fenced``` example (e.g. a PR-template sample) must not spoof the gate.
  const unfenced = unfencedLines(body.split("\n"));
  // Inline `code` spans don't auto-close on GitHub either: blank out any
  // backtick-run-delimited span (equal-length runs pair, so ``a `b` c`` works).
  // ponytail: not full CommonMark span matching; an unbalanced stray backtick
  // over-strips toward fail-closed, which is the safe direction for this gate.
  // Revisit with a real CommonMark span parser only if valid closing refs in
  // backtick-heavy bodies start being over-stripped into false negatives.
  return unfenced.join("\n").replace(/(`+)[\s\S]*?\1/gu, " ");
}

const SLICE_REF_LINE = /^[ \t]*(Refs|Closes)[ \t]+#(\d+)[ \t]+\[slice:[ \t]*([^\]\s][^\]\n]*?)[ \t]*\]/gimu;

// The single `Refs|Closes #<n> [slice: <id>]` line of a slice PR body, or null
// when the body has none or more than one. The slice id is not verified here.
export function extractSliceRef(body: unknown) {
  if (!body || typeof body !== "string") return null;
  const matches = [...stripFencesAndCodeSpans(body).matchAll(SLICE_REF_LINE)];
  if (matches.length !== 1) return null;
  const [, keyword, issue, sliceId] = matches[0];
  if (!(Number(issue) > 0)) return null;
  return { issue: Number(issue), keyword: keyword[0].toUpperCase() + keyword.slice(1).toLowerCase(), sliceId };
}

// The issue number of the body's `Refs` slice line when the body has no closing
// keyword, else null: a lone `Refs` line is then the PR's closing reference.
export function extractLoneRefsIssue(body: string) {
  const slice = extractSliceRef(body);
  return slice?.keyword === "Refs" && extractClosingIssueNumbers(body).length === 0 ? slice.issue : null;
}

function sectionHasBody(section: Section | null | undefined) {
  // A real body needs >=1 non-whitespace line OUTSIDE any fenced code span —
  // a section whose only content is a ```fenced``` block is treated as empty so
  // it cannot spoof the narrative-invariant gate (same stepFence as
  // parseMarkdownSections + extractChecklistItems).
  if (!section) return false;
  return unfencedLines(section.bodyLines).some((line: string) => line.trim().length > 0);
}

// A top-level list marker line (any GFM/CommonMark family: `-`/`*`/`+`,
// ordered `N.`/`N)`, optional leading blockquote `>` runs) with NO checkbox.
// `validatePrBodySpec`-local: unlike `parseChecklistItems` (whose
// `checked: null` state fires ONLY for the bare-dash form — see its
// docstring), this recognizes every marker family, so a mixed AC/DoD section
// (`- [ ] works` next to `* plain`) cannot escape detection just because the
// plain line used a non-dash marker. No leading-space match before the
// marker/blockquote keeps this top-level only: an indented continuation
// (`  - detail`) is sub-content and is not matched. The negative lookahead
// excludes a real checkbox line so `- [ ] works` is never double-counted; the
// lookahead treats end-of-line as a checkbox terminator too (`(?:\s|$)`), so
// an empty checkbox placeholder (`- [ ]`/`- [x]`, no trailing text) is
// excluded rather than mis-caught as a plain bullet — `parseChecklistItems`
// already documents empty placeholders as skipped, and this scan must not
// contradict that.
const TOP_LEVEL_NON_CHECKBOX_BULLET_PATTERN = /^(?:>\s*)*(?:[-*+]|\d+[.)])\s+(?!\[[ xX]\](?:\s|$))(.+?)\s*$/u;

// A spaced Markdown thematic break (`* * *`, `- - -`) also matches
// `TOP_LEVEL_NON_CHECKBOX_BULLET_PATTERN` (marker, whitespace, more marker
// text) but is a divider, not a bullet — `parseChecklistItems` never treats
// it as an item, so counting it here would reject a legitimate AC/DoD
// section over a divider line. `***`/`---` (no spaces) already fail the
// bullet pattern's `\s+` requirement, so only the spaced form needs this
// guard. Same-marker-only via the backreference, and only `-`/`*`/`_` per
// the CommonMark thematic-break rule (3+ of the SAME char, optional spaces,
// nothing else) — `+` is NOT a valid thematic-break marker, so `+ + +`
// stays correctly counted as a real (single-item) plain bullet.
const THEMATIC_BREAK_RE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/u;

/**
 * Scan a flattened section body for top-level non-checkbox bullet lines
 * (`TOP_LEVEL_NON_CHECKBOX_BULLET_PATTERN`). Fence-skipped via the shared
 * `unfencedLines` so a fenced fake bullet cannot spoof this check. Thematic-break
 * divider lines (`THEMATIC_BREAK_RE`) are excluded — see its docstring.
 */
function scanTopLevelNonCheckboxBulletLines(text: unknown) {
  if (typeof text !== "string" || text.length === 0) return [];
  const found: string[] = [];
  for (const line of unfencedLines(text.split(/\r?\n/u))) {
    const match = TOP_LEVEL_NON_CHECKBOX_BULLET_PATTERN.exec(line);
    if (!match || match[1].trim().length === 0) continue;
    const strippedLine = line.replace(/^(?:>\s*)*/u, "").trim();
    if (THEMATIC_BREAK_RE.test(strippedLine)) continue;
    found.push(match[1].trim());
  }
  return found;
}

/**
 * Run `parse` over every section matching `patterns`, deep-flattened past `###`
 * sub-headings: the same section union `extractPrBodyUncheckedChecklistItems`
 * reads. A checkbox or plain bullet under a sub-heading or a duplicate heading
 * therefore counts, and the two surfaces cannot diverge.
 */
function collectDeep<T>(sections: Section[], patterns: readonly RegExp[], parse: (text: string) => T[]): T[] {
  const matched = findAllSectionsByPatterns(sections, patterns);
  return sections.flatMap((section, i) => (matched.includes(section) ? parse(flattenSectionDeep(sections, i)) : []));
}

// ---------------------------------------------------------------------------
// Grill sub-loop body predicates (GRILL-SUBLOOP-*)
// ---------------------------------------------------------------------------
// The loop-grill skill writes its raw Q&A transcript and synthesis to an
// ephemeral tmp artifact and keeps only the canonical synthesized sections
// (Acceptance criteria / Definition of done / Non-goals) plus the sanctioned
// `<!-- loop-grill: ... -->` marker in the durable issue/PR body. The body
// MUST NOT embed the raw grill transcript/synthesis/Q&A headings
// (GRILL-SUBLOOP-NO-EMBED-SYNTHESIS). The pure predicate
// `detectGrillEmbedHeading` is the only mechanically-enforceable part of that
// contract; the judgment-bound clauses
// ("resolve every gap the grill decided", "stale contradicting prose") stay
// agent-level.

/** Case-insensitive **section heading names** that embed grill material. */
export const GRILL_EMBED_HEADING_PATTERNS = Object.freeze([
  /^grill\s+findings$/iu,
  /^grill\s+transcript$/iu,
  /^grill\s+synthesis$/iu,
  /^grill\s+q&a$/iu,
  /^grill\s+qa$/iu,
]);

/**
 * Detect a grill transcript/synthesis/Q&A embed heading in the body. Pure
 * predicate; returns the first offending heading name at any markdown level
 * (# through ######) or null.
 * @param {string} [body]
 * @returns {string|null} the offending heading name, or null when none.
 */
export function detectGrillEmbedHeading(body = "") {
  if (typeof body !== "string" || body.length === 0) return null;
  for (const section of parseMarkdownSections(body)) {
    for (const pattern of GRILL_EMBED_HEADING_PATTERNS) {
      if (pattern.test(String(section.name))) {
        return String(section.name);
      }
    }
  }
  return null;
}

/**
 * Validate that a PR body carries every invariant required to serve as the
 * lightweight spec-of-record: Objective/why, in-scope, explicit non-goals,
 * testable Acceptance criteria (>=1 checkbox item), Definition of done
 * (>=1 checkbox item), Open questions/risks, and — unless issue-less mode is
 * requested — a GitHub closing-keyword issue reference. Reuses the generic
 * markdown logic so there is no parallel validator. Fails closed: every missing
 * invariant is reported under its distinct `missing_*` code (plus the two
 * `*_not_checkboxes` codes for a plain-bullet AC/DoD section). Pure; no I/O.
 *
 * Issue-less mode (`issueLess: true`): the closing-issue linkage flips from
 * REQUIRED to FORBIDDEN (the PR is the sole artifact), failing closed under
 * `unexpected_closing_issue_reference` — distinct from
 * `missing_closing_issue_reference` (tracker-backed, the default).
 * `expectedIssue` and `issueLess` are mutually exclusive; callers pick exactly
 * one mode.
 *
 * `requireOpenQuestions` (default `true`): the tracker-backed PR-description
 * contract does not name an Open questions/risks section; pass `false` (see
 * `validateTrackerBackedPrBodySpec`) to skip that check without touching any
 * other invariant.
 *
 * @param {{ body?: string, expectedIssue?: number, issueLess?: boolean, requireOpenQuestions?: boolean }} input
 * @returns {{ checker: "validate-pr-body-spec", ok: boolean, errors: { code: string, message: string }[], sections: string[], acItems: string[], dodItems: string[], closesIssues: number[] }}
 */
export function validatePrBodySpec({ body = "", expectedIssue = null, issueLess = false, requireOpenQuestions = true }: { body?: string; expectedIssue?: number | null; issueLess?: boolean; requireOpenQuestions?: boolean } = {}) {
  if (issueLess && Number.isInteger(expectedIssue)) {
    // Fail closed at the library boundary too (not just the CLI): the two modes
    // are contradictory and silently preferring one would hide caller bugs.
    throw new Error("validatePrBodySpec: issueLess and expectedIssue are mutually exclusive; pass exactly one issue-linkage mode");
  }
  const bodyText = typeof body === "string" ? body : "";
  const sections = parseMarkdownSections(bodyText);
  const errors: Array<{ code: string; message: string }> = [];

  for (const [key, { code, label, patterns }] of Object.entries(PR_BODY_SPEC_NARRATIVE_SECTIONS)) {
    if (key === "open_questions" && !requireOpenQuestions) continue;
    // Non-goals is read as the refinement floor reads it, so the two cannot drift.
    const present = key === "non_goals" ? hasNonGoalsContent(bodyText) : sectionHasBody(findSectionByPatterns(sections, patterns));
    if (!present) {
      errors.push({ code, message: `Missing or empty ${label} section.` });
    }
  }

  // Checkbox markers are REQUIRED (not just any bullet): the completeness
  // block (extractPrBodyUncheckedChecklistItems) only ever sees checkbox
  // items, so a plain bullet here would fail-open the completeness check
  // even though this validator accepted it. The plain-bullet scan reads the
  // SAME section set the completeness block reads (collectDeep), not just the
  // first section. The plain-bullet scan runs INDEPENDENTLY of the checkbox
  // parse and is checked FIRST: an AC/DoD section made entirely of non-dash
  // plain bullets (`* plain`, `1. plain`) yields zero parsed checkbox items, so
  // gating the scan on "items found" would misreport that case as
  // missing_acceptance_criteria/missing_definition_of_done instead of the
  // distinct *_not_checkboxes code.
  const checkChecklist = (patterns: readonly RegExp[], label: string, [plainCode, missingCode]: [string, string], missingMessage: string) => {
    const parsed = collectDeep(sections, patterns, parseChecklistItems);
    const plainBullets = collectDeep(sections, patterns, scanTopLevelNonCheckboxBulletLines);
    if (plainBullets.length > 0) {
      errors.push({
        code: plainCode,
        message: `${label} must use checkbox markers ('- [ ]'/'- [x]'), not plain bullets (found ${plainBullets.length} plain bullet(s)); plain bullets fail-open the completeness block.`,
      });
    } else if (parsed.length === 0) {
      errors.push({ code: missingCode, message: missingMessage });
    }
    return parsed.filter((item) => item.checked !== null).map((item) => item.text);
  };
  const acItems = checkChecklist(
    ACCEPTANCE_SECTION_PATTERNS,
    "Acceptance criteria",
    ["acceptance_criteria_not_checkboxes", "missing_acceptance_criteria"],
    "Missing testable Acceptance criteria (no checkbox items found).",
  );
  const dodItems = checkChecklist(
    DOD_SECTION_PATTERNS,
    "Definition of done",
    ["definition_of_done_not_checkboxes", "missing_definition_of_done"],
    "Missing Definition of done (no checkbox items found).",
  );

  const closesIssues = extractClosingIssueNumbers(bodyText);
  // A `Refs #<n> [slice: <id>]` line is the closing reference of a slice PR body only when no closing keyword is present.
  const loneRefsIssue = extractLoneRefsIssue(bodyText);
  if (!issueLess && loneRefsIssue !== null) closesIssues.push(loneRefsIssue);
  if (issueLess) {
    if (closesIssues.length > 0) {
      errors.push({
        code: "unexpected_closing_issue_reference",
        message: `Issue-less PR body MUST NOT carry a closing reference to an issue that doesn't back it (found ${closesIssues.map((n) => `#${n}`).join(", ")}).`,
      });
    }
  } else if (closesIssues.length === 0) {
    errors.push({
      code: "missing_closing_issue_reference",
      message: "Missing a GitHub closing-keyword issue reference (e.g. `Closes #123`) or a `Refs #123 [slice: <id>]` slice line.",
    });
  // `!`: Number.isInteger proved the number.
  } else if (Number.isInteger(expectedIssue) && !closesIssues.includes(expectedIssue!)) {
    errors.push({
      code: "closes_wrong_issue",
      message: `PR body closes ${closesIssues.map((n) => `#${n}`).join(", ")}, not the expected #${expectedIssue}.`,
    });
  }

  return {
    checker: "validate-pr-body-spec",
    ok: errors.length === 0,
    errors,
    sections: sections.map((s) => s.name),
    acItems,
    dodItems,
    closesIssues,
  };
}

/**
 * Validate a TRACKER-BACKED PR's own body against the PR-description contract
 * (skills/docs/copilot-loop-operations.md "PR description contract"):
 * Acceptance criteria + Definition of done checklists, an explicit
 * Non-goals section, and a `Closes #N`/`Fixes #N` reference — regardless of
 * whether the linked issue itself already carries a refinement artifact. A
 * linked issue with real ACs is necessary but not sufficient: the PR body is
 * the portable spec-of-record a tracker-agnostic consumer reads.
 *
 * Thin wrapper over `validatePrBodySpec`, not a second divergent checker:
 * `requireOpenQuestions: false` because the tracker-backed contract, unlike
 * the lightweight PR-body-as-spec path, does not require an Open
 * questions/risks section. `expectedIssue` is only checked when the PR closes
 * exactly ONE issue — an umbrella PR closing several is not required to name
 * any single one of them in the `expectedIssue` slot (each linked issue's
 * refinement is verified separately by the caller).
 *
 * @param {{ body?: string, closingIssues?: number[] }} input
 * @returns {ReturnType<typeof validatePrBodySpec>}
 */
export function validateTrackerBackedPrBodySpec({ body = "", closingIssues = [] }: { body?: string; closingIssues?: number[] } = {}) {
  const expectedIssue = Array.isArray(closingIssues) && closingIssues.length === 1 ? closingIssues[0] : null;
  return validatePrBodySpec({ body, expectedIssue, requireOpenQuestions: false });
}

// The exact section names, each anchored to the whole heading name. Array order
// is the name priority (`Definition of done` before `DoD`). An exact name wins
// over another accepted form (`findAcceptedSectionIndex`). Three intended
// differences from the former H2-only reader: names pass through heading normalization (a
// trailing colon, a closing `#` run and emphasis are stripped), so `##
// Acceptance criteria:` and `## **Definition of done**` match; the section
// parser is fence-aware, so a fenced `##` line no longer ends a section; and a
// spec section nested under another selected spec section (for example `###
// Non-goals` under `## Acceptance criteria`) is excluded from the parent's
// items, where the H2 reader counted them in the parent. Each change can alter
// the specDigest of a body that uses those forms.
const SPEC_SECTION_NAME_PATTERNS = Object.freeze({
  acceptanceCriteria: Object.freeze([/^acceptance criteria$/i]),
  definitionOfDone: Object.freeze([/^definition of done$/i, /^dod$/i]),
  nonGoals: Object.freeze([/^non-goals$/i, /^non goals$/i]),
});

// `##` ranks first, deeper levels follow in ascending order, and `#` ranks
// last: an H1 is usually a document title or a quoted heading.
function specHeadingLevelRank(level: number) {
  return level === 1 ? Infinity : level;
}

/**
 * Index of the section matching one spec name family: the best heading level
 * rank wins (`##`, then `###` ... `######`, then `#`), then name priority,
 * then document order. So a quoted `### Acceptance criteria` nested under
 * `## Context` never outranks a real `## Acceptance criteria` later in the
 * body. -1 when none matches.
 */
function findSpecSectionIndex(sections: Section[], patterns: readonly RegExp[]) {
  let bestIndex = -1;
  let bestLevelRank = Infinity;
  let bestNameRank = Infinity;
  for (let i = 0; i < sections.length; i += 1) {
    const nameRank = patterns.findIndex((pattern) => pattern.test(sections[i].name));
    if (nameRank === -1) continue;
    const levelRank = specHeadingLevelRank(sections[i].level);
    if (
      bestIndex === -1 ||
      levelRank < bestLevelRank ||
      (levelRank === bestLevelRank && nameRank < bestNameRank)
    ) {
      bestIndex = i;
      bestLevelRank = levelRank;
      bestNameRank = nameRank;
    }
  }
  return bestIndex;
}

// The one list of accepted section headings for the floor, the spec extraction and `refine verify`.
const ACCEPTED_SECTION_PATTERNS = Object.freeze({
  acceptanceCriteria: ACCEPTANCE_SECTION_PATTERNS,
  definitionOfDone: DOD_SECTION_PATTERNS,
  nonGoals: PR_BODY_SPEC_NARRATIVE_SECTIONS.non_goals.patterns,
});

// The section of one family: an exact name first, then the decorated first accepted name, then an alias.
// A matrix-named heading (`## AC / DoD matrix`) comes after every other decorated or alias match below level 1.
// A level-1 heading with a decorated or alias name is often the document title, so it is selected only when no
// deeper heading without a matrix name matches. -1 when none matches.
function findAcceptedSectionIndex(sections: Section[], family: SpecFamily) {
  const patterns = ACCEPTED_SECTION_PATTERNS[family];
  // Blanked names keep the indices aligned with `sections`.
  const noMatrix = sections.map((s) =>
    (s.level === 1 || MATRIX_SECTION_PATTERNS.some((p) => p.test(s.name)) ? { ...s, name: "" } : s));
  for (const [list, tier] of [
    [sections, SPEC_SECTION_NAME_PATTERNS[family]],
    [noMatrix, [patterns[0]]],
    [noMatrix, patterns],
    [sections, [patterns[0]]],
    [sections, patterns],
  ] as const) {
    const index = findSpecSectionIndex(list, tier);
    if (index !== -1) return index;
  }
  return -1;
}

/** True when the Non-goals section holds a line outside fenced code, sub-headings included. Pure. */
export function hasNonGoalsContent(body: unknown) {
  const section = readSpecSectionBodies(body).nonGoals ?? "";
  return unfencedLines(section.split("\n")).some((line: string) => line.trim().length > 0);
}

/**
 * Read the AC, DoD and Non-goals section bodies of a spec body at ANY heading
 * level (`##`, `###`, ...). Each body is flattened past deeper sub-headings,
 * so a `##` section keeps its nested `###` items. The flatten skips a
 * deeper sub-section that ANOTHER family selected (with its descendants), so
 * a selected `### Definition of done` nested under `## Acceptance criteria`
 * is never counted twice. Non-goals has two differences: with a valid matrix,
 * only a sub-section with an exact AC or DoD name leaves its text; and a
 * section or sub-section that holds a matrix table loses the lines of that
 * table (list items stay). A level-1 section whose name is not an exact name of
 * its family is not flattened: only its direct lines count, because such a
 * heading is often the document title. A missing section is null. Pure.
 *
 * @param {string} body
 * @returns {{ acceptanceCriteria: string|null, definitionOfDone: string|null, nonGoals: string|null }}
 */
export function readSpecSectionBodies(body: unknown) {
  const sections = parseMarkdownSections(typeof body === "string" ? body : "");
  const indices = {
    acceptanceCriteria: findAcceptedSectionIndex(sections, "acceptanceCriteria"),
    definitionOfDone: findAcceptedSectionIndex(sections, "definitionOfDone"),
    nonGoals: findAcceptedSectionIndex(sections, "nonGoals"),
  };
  const selected = new Set(Object.values(indices).filter((index) => index !== -1));
  // With a valid matrix the AC and DoD sections are unused, so only an exact name leaves the Non-goals text.
  const nonGoalsSkip = !detectAcDodMatrix(body).valid ? selected : new Set((["acceptanceCriteria", "definitionOfDone"] as const)
    .map((family) => findSpecSectionIndex(sections, SPEC_SECTION_NAME_PATTERNS[family])));
  const withoutMatrix = sections.map((section) => {
    // The added heading is line 0, so body line i is table line i + 1.
    const tables = findMatrixTables(`## ${section.name}\n${section.bodyLines.join("\n")}`);
    const bodyLines = section.bodyLines.filter((line, i) =>
      /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s/u.test(line) || !tables.some((t) => i + 1 >= t.start && i + 1 < t.end));
    return { ...section, bodyLines };
  });
  const read = (family: SpecFamily, list = sections, skip = (i: number) => selected.has(i)) => {
    const index = indices[family];
    if (index === -1) return null;
    const { level, name, bodyLines } = list[index];
    const title = level === 1 && !SPEC_SECTION_NAME_PATTERNS[family].some((pattern) => pattern.test(name));
    return title ? bodyLines.join("\n") : flattenSectionDeep(list, index, skip);
  };
  return {
    acceptanceCriteria: read("acceptanceCriteria"),
    definitionOfDone: read("definitionOfDone"),
    nonGoals: read("nonGoals", withoutMatrix, (i) => nonGoalsSkip.has(i)),
  };
}

/**
 * Extract the UNCHECKED AC/DoD checkbox items from a PR body's own
 * Acceptance criteria / Definition of done checklists — the derived,
 * self-contained checklist that mirrors the linked issue's AC/DoD/Non-goals
 * matrix. Any unchecked `- [ ]` in those sections means an acceptance
 * criterion or definition-of-done item is still open, and the deterministic
 * pre-approval block (`upsert-checkpoint-verdict.mjs`) fails the gate closed:
 * the round is `blocked` and the PR cannot reach approval with an open
 * acceptance criterion. This enforces COMPLETENESS (nothing left
 * unchecked/forgotten), not truthfulness — a dishonestly-ticked `[x]` passes
 * this mechanical check and remains the reviewer/judge's responsibility
 * (ACCEPT-CRITERIA-VERIFY-AND-REFLECT). Composes with
 * `tick-verified-checkboxes.mjs`: a box the gate could not verify stays
 * unchecked and therefore blocks.
 *
 * Pure; no I/O. Reuses the shared section patterns and checklist parser
 * (same `parseMarkdownSections` + `extractUncheckedChecklistItems` seams as
 * `detectIssueRefinementArtifact` / `validatePrBodySpec`) so no parallel
 * parser can drift. Sections absent from the body contribute no items — the
 * draft-exit `validateTrackerBackedPrBodySpec` check already owns
 * requiring the sections to EXIST.
 *
 * @param {{ body?: string }} input
 * @returns {{ uncheckedAcItems: string[], uncheckedDodItems: string[] }}
 */
export function extractPrBodyUncheckedChecklistItems({ body = "" } = {}) {
  const unchecked = (item: ChecklistItem) => item.checked === false;
  return {
    uncheckedAcItems: collectPrBodyChecklistItems(body, ACCEPTANCE_SECTION_PATTERNS, unchecked),
    uncheckedDodItems: collectPrBodyChecklistItems(body, DOD_SECTION_PATTERNS, unchecked),
  };
}

// Union the items accepted by `keep` across ALL sections matching each pattern
// family (exact-first ordered), flattening each section past its deeper
// sub-headings: a body nesting ACs under `###` subsections, or
// repeating an AC/DoD heading, must not hide unchecked boxes from the
// deterministic completeness block. Deduped by text (same box re-read in a
// duplicate section is the same box).
function collectPrBodyChecklistItems(body: unknown, patterns: readonly RegExp[], keep: (item: ChecklistItem) => boolean) {
  if (typeof body !== "string" || body.length === 0) return [];
  const items = collectDeep(parseMarkdownSections(body), patterns, parseChecklistItems).filter(keep).map((item) => item.text);
  return [...new Set(items)];
}

/**
 * The trimmed label of every checkbox row (`- [ ]` and `- [x]`) in a PR body's
 * Acceptance criteria and Definition of done sections, read with the same
 * sections and deep flattening as {@link extractPrBodyUncheckedChecklistItems}.
 * A plain bullet has no checkbox and is not a label. Pure.
 *
 * @param {{ body?: string }} input
 * @returns {string[]}
 */
export function extractPrBodyChecklistLabels({ body = "" } = {}) {
  const hasCheckbox = (item: ChecklistItem) => item.checked !== null;
  return [...new Set([
    ...collectPrBodyChecklistItems(body, ACCEPTANCE_SECTION_PATTERNS, hasCheckbox),
    ...collectPrBodyChecklistItems(body, DOD_SECTION_PATTERNS, hasCheckbox),
  ])];
}

/**
 * The entries of a reviewer's `verifiedItems` array whose trimmed text is not
 * one of `labels` (the poster's exact trimmed match). A non-string entry is
 * returned as its JSON text. Pure.
 *
 * @param {unknown} verifiedItems
 * @param {string[]} labels
 * @returns {string[]}
 */
export function findUnknownVerifiedItems(verifiedItems: unknown, labels: readonly string[]) {
  if (!Array.isArray(verifiedItems)) return [];
  const known = new Set(labels);
  return verifiedItems
    .filter((item) => !(typeof item === "string" && known.has(item.trim())))
    .map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
}

/**
 * 0-based line indices (of `body.split("\n")`) inside the Acceptance criteria
 * sections and, unless `acOnly`, the Definition of done sections. Uses the
 * same section union and deep flattening as
 * {@link extractPrBodyUncheckedChecklistItems}. Heading lines are excluded.
 *
 * @param {string} body
 * @param {{ acOnly?: boolean }} [options]
 * @returns {Set<number>}
 */
export function checklistSectionLineIndices(body: unknown, { acOnly = false } = {}) {
  const sections = parseMarkdownSections(body);
  const families = acOnly ? [ACCEPTANCE_SECTION_PATTERNS] : [ACCEPTANCE_SECTION_PATTERNS, DOD_SECTION_PATTERNS];
  const matched = new Set(families.flatMap((patterns) => findAllSectionsByPatterns(sections, patterns)));
  const indices = new Set<number>();
  for (let i = 0; i < sections.length; i += 1) {
    if (!matched.has(sections[i])) continue;
    for (let j = i; j < sections.length && (j === i || sections[j].level > sections[i].level); j += 1) {
      for (let k = 1; k <= sections[j].bodyLines.length; k += 1) indices.add(sections[j].line + k);
    }
  }
  return indices;
}

/**
 * The one GFM checkbox-row grammar (CHECKLIST-SCOPE-ONE-MODEL): optional indent, blockquote
 * prefix, a `-*+` or `N.`/`N)` marker, a `[ ]`/`[x]` box, then the label and an optional `\r`.
 * Groups: 1 indent, 2 quote, 3 marker, 4 mark, 5 rest, 6 cr.
 */
export const CHECKBOX_ROW_RE = /^(\s*)((?:>\s*)*)([-*+]|\d+[.)])\s+\[([ xX])\]\s+([^\r]*?)(\r?)$/u;

/**
 * Per-line checklist scope of a body, indexed like `body.split(/\r?\n/)`:
 * "ac" or "dod" for a line under an Acceptance criteria / Definition of done
 * section (nearest matching ancestor wins, so a `### Definition of done`
 * nested under `## Acceptance criteria` is "dod"), null for any other line,
 * undefined for a line inside fenced code. One scope model for every
 * tick-integrity consumer (CHECKLIST-SCOPE-ONE-MODEL).
 *
 * @param {string} body
 * @returns {Array<"ac"|"dod"|null|undefined>}
 */
export function checklistLineScopes(body: unknown) {
  const lines = typeof body === "string" ? body.split(/\r?\n/u) : [];
  const scopes: Array<"ac" | "dod" | null | undefined> = new Array(lines.length).fill(undefined);
  const sections = parseMarkdownSections(body);
  const mark = (from: number, texts: string[], scope: "ac" | "dod" | null) => {
    let fence: ReturnType<typeof stepFence>["fence"] = null;
    texts.forEach((text, k) => {
      const step = stepFence(fence, text);
      fence = step.fence;
      if (!step.insideFence) scopes[from + k] = scope;
    });
  };
  mark(0, lines.slice(0, sections[0]?.line ?? lines.length), null);
  const stack: Array<{ level: number; scope: "ac" | "dod" | null }> = [];
  for (const section of sections) {
    // `!`: the length check proved an entry.
    while (stack.length > 0 && stack.at(-1)!.level >= section.level) stack.pop();
    const own = ACCEPTANCE_SECTION_PATTERNS.some((p) => p.test(section.name))
      ? "ac"
      : DOD_SECTION_PATTERNS.some((p) => p.test(section.name)) ? "dod" : (stack.at(-1)?.scope ?? null);
    stack.push({ level: section.level, scope: own });
    mark(section.line + 1, section.bodyLines, own);
  }
  return scopes;
}

/**
 * Decide what an enqueue caller should do with a refinement-artifact result,
 * so an un-refined item never lands in the Next Up pickup column in the first
 * place. The draft gate remains the backstop for whatever slips through.
 *
 * Pure decision table, no I/O:
 *   - target isn't the pickup column, or the artifact is present → enqueue
 *     as requested.
 *   - pickup target, artifact missing, interactive caller → block (caller
 *     throws; no mutation).
 *   - pickup target, artifact missing, headless/auto caller → divert (caller
 *     parks the item in the non-pickup column instead of failing the run).
 *
 * A complete artifact whose spec changed after the latest grill
 * (`specChangedSinceGrill`, GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL) is treated
 * like a missing artifact.
 *
 * @param {{ artifact: ReturnType<typeof detectIssueRefinementArtifact>, targetIsPickup: boolean, auto?: boolean, specChangedSinceGrill?: boolean }} input
 * @returns {{ action: "enqueue" } | { action: "block"|"divert", reason: string, missing: string[] }}
 */
export function decideEnqueueRefinementGate({ artifact, targetIsPickup, auto = false, specChangedSinceGrill = false }: { artifact: { finding: string | null }; targetIsPickup: boolean; auto?: boolean; specChangedSinceGrill?: boolean }): EnqueueDecision {
  if (!targetIsPickup) {
    return { action: "enqueue" };
  }
  // `artifact.finding === null` is the explicit "passes the full refinement
  // check" signal (a valid AC→DoD mapping matrix + an explicit Non-goals
  // section, or a resolvable linked refinement doc + Non-goals), clearer than
  // reading `hasACs`, whose name understates what it covers.
  if (artifact.finding === null) {
    if (!specChangedSinceGrill) return { action: "enqueue" };
    const reason =
      `Issue spec changed after the latest grill (${SPEC_CHANGED_SINCE_GRILL_REASON}): a comment or body edit came after what the latest "🔬 Grill / refinement results" comment covers. ` +
      "Re-grill the issue so the new content is folded into the body and its AC / DoD matrix " +
      "(rule GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue a spec the grill has not seen.";
    return { action: auto ? "divert" : "block", reason, missing: ["grill pass after the latest spec change"] };
  }
  // artifact present but the contract-mandated Non-goals section is
  // absent/empty — a distinct failure with its own guidance.
  if (artifact.finding === MISSING_EXPLICIT_NON_GOALS_FINDING) {
    const reason =
      "Issue carries a refinement artifact but no explicit Non-goals section. " +
      "Add an explicit `## Non-goals` section to the issue body " +
      "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue without an explicit Non-goals section.";
    return { action: auto ? "divert" : "block", reason, missing: ["explicit Non-goals section"] };
  }
  // matrix present but empty/malformed/identifier-only — name the shape
  // defect so the fix targets the mapping table, not a missing section.
  if (artifact.finding === MALFORMED_AC_DOD_MATRIX_FINDING) {
    const reason =
      "Issue carries an AC→DoD mapping matrix but it is empty, malformed, or identifier-only/tautological (e.g. `AC1 → D1`). " +
      "Rewrite the mapping table so each row maps a concrete acceptance-criterion outcome to concrete completion evidence " +
      "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue on a malformed matrix.";
    return { action: auto ? "divert" : "block", reason, missing: ["valid AC→DoD mapping matrix"] };
  }
  // matrix absent (whether or not the body carries duplicate issue-side
  // checklists) — the mapping table is the authoritative issue artifact.
  if (artifact.finding === MISSING_AC_DOD_MATRIX_FINDING) {
    const reason =
      "Issue carries Acceptance criteria / Definition of done content but no authoritative AC→DoD mapping matrix — under matrix-on-issue/checklist-on-PR the mapping table is the authoritative issue artifact (#1951). " +
      "Add a semantic AC→DoD mapping table to the issue body (each acceptance-criterion outcome mapped to its required completion evidence), and an explicit Non-goals section if one is not already present " +
      "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue without the mapping matrix.";
    return { action: auto ? "divert" : "block", reason, missing: ["AC→DoD mapping matrix"] };
  }
  const missing = [...REFINEMENT_ARTIFACT_SOURCES];
  const reason =
    `Issue has no refinement artifact (none of: ${missing.join(", ")}). ` +
    "Refine the issue to the authoritative AC→DoD mapping matrix (a criterion and evidence table, with a Slice column on a multi-slice issue, mapping each acceptance-criterion outcome to its required completion evidence) plus an explicit Non-goals section — " +
    "or link a refinement doc (tmp/refinement/*.md), which is a complete artifact on its own " +
    "(e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself), or the refiner) — before it enters the pickup queue.";
  return { action: auto ? "divert" : "block", reason, missing };
}

/**
 * Apply the pickup-column refinement gate to one issue: fetch the issue body,
 * its comments and its body `lastEditedAt` (GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL), run `decideEnqueueRefinementGate`, and throw the canonical `GH_API_ERROR` /
 * `MISSING_REFINEMENT_ARTIFACT` on failure. This is the single
 * gate-application orchestration shared by `queue add` (enqueue-time) and
 * `queue move` (move-time) — never a second copy. It returns the gate decision
 * so add-only (divert/park) and move-only (refined-flag) handling stays with
 * each caller.
 *
 * @param {{ issueNumber: number, repo: string, env: object, runChild: Function, auto?: boolean }} input
 * @returns {Promise<{ action: "enqueue" } | { action: "divert"|"block", reason: string, missing: string[] }>}
 */
export async function runPickupRefinementGate({ issueNumber, repo, env, runChild, auto = false, repoRoot = null }: { issueNumber: number; repo: string; env: object; runChild: Function; auto?: boolean; repoRoot?: string | null }) {
  const { body, lastEditedAt, comments, commentsTruncated } = await fetchSpecChangeFacts({ repo, number: issueNumber, env, runChild });
  // a linked refinement doc satisfies the gate only when it actually
  // resolves. Paths follow the `tmp/refinement/*.md` convention and are
  // anchored to the caller's repo root (`repoRoot` option, falling back to
  // process.cwd()) — never the ambient cwd of whichever subdirectory the
  // gate happened to run from.
  const docAnchor = repoRoot ?? process.cwd();
  const artifact = detectIssueRefinementArtifact({
    body,
    resolveLinkedDoc: (p: string) => existsSync(path.isAbsolute(p) ? p : path.resolve(docAnchor, p)),
  });
  // Cast: refinement-grill-state.mts is not typed yet, so its defaults infer never[] and null.
  const specChangedSinceGrill = detectSpecChangedSinceGrill({ comments, bodyLastEditedAt: lastEditedAt, commentsTruncated } as unknown as Parameters<typeof detectSpecChangedSinceGrill>[0]);
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto, specChangedSinceGrill });
  if (decision.action === "block") {
    throw Object.assign(new Error(decision.reason), {
      code: "MISSING_REFINEMENT_ARTIFACT",
      missing: decision.missing,
    });
  }
  return decision;
}

/**
 * Comparable items of a spec section body: each list item with its wrapped continuation lines joined.
 * Prose paragraphs, rules and comments are not items. Fenced code is skipped. Empty checkbox placeholders yield no item.
 */
function extractComparableItems(body: string) {
  const items: string[] = [];
  let open = false;
  for (const line of unfencedLines(body.split(/\r?\n/u))) {
    if (line.trim() === "") {
      open = false;
      continue;
    }
    const marker = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+(.*)$/u.exec(line);
    if (marker) {
      items.push(marker[1].replace(/^\[[ xX]\]\s*/u, "").trim());
      open = true;
    } else if (open) {
      items[items.length - 1] = `${items[items.length - 1]} ${line.replace(/^\s*(?:>\s*)*/u, "").trim()}`;
    }
  }
  return items.filter((item) => item.length > 0);
}

const NON_GOAL_PATTERNS = PR_BODY_SPEC_NARRATIVE_SECTIONS.non_goals.patterns;
const SECTION_FAMILIES = [PR_BODY_SPEC_NARRATIVE_SECTIONS.in_scope.patterns, ACCEPTANCE_SECTION_PATTERNS, DOD_SECTION_PATTERNS, NON_GOAL_PATTERNS];

// Flatten deeper sub-headings into the section, skipping sub-sections another family selected.
function sectionItems(sections: Section[], patterns: readonly RegExp[], skipFamilies: ReadonlyArray<readonly RegExp[]> = SECTION_FAMILIES) {
  const index = findSpecSectionIndex(sections, patterns);
  if (index === -1) return [];
  const selected = new Set(skipFamilies.map((family) => findSpecSectionIndex(sections, family)).filter((i) => i !== -1));
  selected.delete(index);
  return extractComparableItems(flattenSectionDeep(sections, index, (i) => selected.has(i)));
}

/**
 * The non-goal items of a spec body, read exactly as `diffPrBodyAgainstIssue` reads them:
 * the merged canonical non-goals headings, descendant headings flattened, sub-sections another
 * family selects skipped, checkbox and blockquote markers stripped. Pure.
 *
 * @param {string} body
 * @returns {string[]}
 */
export function readNonGoalItems(body: unknown) {
  return sectionItems(parseMarkdownSections(typeof body === "string" ? body : ""), NON_GOAL_PATTERNS);
}

const normalizeSpecItem = (text: unknown) =>
  String(text).replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").replace(/^\[[ xX]\]\s*/u, "").replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * Compare the PR body's In scope and Non-goals items with the linked issue body. Returns
 * stale-surface-shaped hits `{ kind: "pr-body", side, needle, file, line, site }`
 * for every PR item the issue lacks and every issue item the PR lacks. `file` is `pr-body/<section-slug>`
 * for a PR-side hit and `issue-body/<section-slug>` for an issue-side hit, so the two sides never share a
 * site. `line` is the 1-based index in the list that holds the item, `site` is `file:line`. The AC and DoD
 * sections are not compared: `pr create` renders them from the issue matrix. An issue without a valid
 * matrix yields one `issue-body/issue-matrix` hit. Pure.
 *
 * @param {{ prBody?: string, issueBody?: string }} input
 */
export function diffPrBodyAgainstIssue({ prBody = "", issueBody = "" } = {}) {
  const prSections = parseMarkdownSections(prBody);
  const issueSections = parseMarkdownSections(issueBody);
  const inScopePatterns = PR_BODY_SPEC_NARRATIVE_SECTIONS.in_scope.patterns;
  const nonGoalPatterns = NON_GOAL_PATTERNS;
  // The issue side reads only in-scope and non-goals from sections (AC/DoD come from the matrix), so only those families are skipped there.
  const prList = (patterns: readonly RegExp[]) => sectionItems(prSections, patterns);
  const issueList = (patterns: readonly RegExp[]) => sectionItems(issueSections, patterns, [inScopePatterns, nonGoalPatterns]);
  const hits: Array<{ kind: "pr-body"; side: string; needle: string; file: string; line: number; site: string }> = [];
  const compare = (slug: string, prItems: string[], issueItems: string[]) => {
    const add = (side: string, prefix: string, items: string[], other: string[]) => {
      const file = `${prefix}/${slug}`;
      const known = new Set(other.map(normalizeSpecItem));
      items.forEach((needle, index) => {
        if (!known.has(normalizeSpecItem(needle))) hits.push({ kind: "pr-body", side, needle, file, line: index + 1, site: `${file}:${index + 1}` });
      });
    };
    add("pr", "pr-body", prItems, issueItems);
    add("issue", "issue-body", issueItems, prItems);
  };
  if (findSpecSectionIndex(issueSections, inScopePatterns) !== -1) {
    compare("in-scope", prList(inScopePatterns), issueList(inScopePatterns));
  }
  try {
    derivePrChecklistsFromIssueMatrix({ body: issueBody });
  } catch (error) {
    hits.push({ kind: "pr-body", side: "issue", needle: (error as Error).message /* the derive call throws Error only */, file: "issue-body/issue-matrix", line: 0, site: "issue-body/issue-matrix" });
  }
  compare("non-goals", readNonGoalItems(prBody), issueList(nonGoalPatterns));
  return hits;
}

/**
 * The one reader of grill facts: startup and the grill detector both build
 * their snapshot here, so both see the same comments and the same open-gap
 * count (GRILL-SUBLOOP-SIMPLICITY-REVIEW). Pure.
 *
 * @param {{body?: string, comments?: Array, bodyLastEditedAt?: string|null, commentsTruncated?: boolean, surface?: string, resolveLinkedDoc?: (path: string) => boolean}} input
 */
export function buildGrillFactsSnapshot({ body = "", comments = [], bodyLastEditedAt = null, commentsTruncated = false, surface = "issue", resolveLinkedDoc }: { body?: string; comments?: unknown[]; bodyLastEditedAt?: string | null; commentsTruncated?: boolean; surface?: string; resolveLinkedDoc?: (path: string) => boolean } = {}) {
  const provenance = detectGrillProvenance(comments);
  const review = readSimplicityReview(comments);
  return normalizeGrillSnapshot({
    loaded: true,
    detectRan: true,
    surface,
    openGapCount: detectIssueRefinementArtifact({ body, resolveLinkedDoc }).finding ? 1 : 0,
    unresolvedGapCount: 0,
    provenanceRecorded: provenance.provenanceRecorded,
    provenanceBypass: provenance.bypass,
    simplestDesign: Boolean(extractSection(stripFencedCode(body), "Simplest design")),
    simplicityReview: review.reason === null,
    simplicityReviewFinding: review.reason === null ? null : review,
    // The same cast as in runPickupRefinementGate.
    specChangedSinceGrill: detectSpecChangedSinceGrill({ comments, bodyLastEditedAt, commentsTruncated } as unknown as Parameters<typeof detectSpecChangedSinceGrill>[0]),
  });
}
