// The rules of a pull request body: the body-as-spec contract, the checklist reads and the
// render of the checklists from the issue matrix. Pure; no I/O.
import { extractClosingIssueNumbers, extractLoneRefsIssue, extractSliceRef } from "../github/issue-references.mts";
import { flattenSectionDeep, parseMarkdownSections, stepFence, unfencedLines, type Section } from "./markdown-sections.mts";
import {
  ACCEPTANCE_SECTION_PATTERNS,
  DOD_SECTION_PATTERNS,
  IN_SCOPE_SECTION_PATTERNS,
  NON_GOAL_SECTION_PATTERNS,
  checklistSection,
  derivePrChecklistsFromIssueMatrix,
  findAllSectionsByPatterns,
  findSectionByPatterns,
  findSpecSectionIndex,
  hasNonGoalsContent,
  outcomeProse,
  parseChecklistItems,
  readNonGoalItems,
  sectionItems,
  type ChecklistItem,
} from "./issue-refinement-artifact.mts";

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
 * PR-body-as-spec invariant sections (lightweight path).
 *
 * When a lightweight session uses the PR description itself as the
 * spec-of-record (no committed phase/plan doc), the PR body must still carry
 * the same invariants a durable spec doc would. AC/DoD reuse ACCEPTANCE_SECTION_PATTERNS
 * and DOD_SECTION_PATTERNS of issue-refinement-artifact.mts; these are the other narrative sections.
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
    patterns: IN_SCOPE_SECTION_PATTERNS,
  },
  non_goals: {
    code: "missing_explicit_non_goals",
    label: "Explicit non-goals",
    patterns: NON_GOAL_SECTION_PATTERNS,
  },
  open_questions: {
    code: "missing_open_questions",
    label: "Open questions/risks",
    patterns: [/^open questions\b/iu, /^risks?\b/iu, /^questions\b/iu],
  },
});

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
  const inScopePatterns = IN_SCOPE_SECTION_PATTERNS;
  const nonGoalPatterns = NON_GOAL_SECTION_PATTERNS;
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
