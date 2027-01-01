/**
 * Shared markdown-section helpers. Two readers stay separate because they differ
 * in heading level and fences: `extractSection` and its siblings read one
 * `## <heading>` section (up to the next H2), and `parseMarkdownSections` reads
 * every heading level and skips headings inside fenced code.
 */

/** Build the case-insensitive, multiline `^## <heading>$` matcher shared by
 * extractSection/hasSection/stripSection. */
export function buildSectionHeadingPattern(headingText: unknown): RegExp {
  // Public export: a non-string or empty heading has no section to match, so
  // return a never-match pattern rather than throwing (non-string) or building
  // a bare `^##\s+\s*$` that matches any H2 (empty). Every in-repo caller passes
  // a canonical heading string; this only hardens the new public boundary.
  if (typeof headingText !== "string" || headingText.length === 0) {
    return /(?!)/u;
  }
  const escapedHeading = headingText.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^##\\s+${escapedHeading}\\s*$`, "imu");
}

/**
 * Extract the trimmed body of a `## <headingText>` section from `body`, or
 * null when the heading isn't present.
 */
export function extractSection(body: unknown, headingText: string): string | null {
  if (typeof body !== "string" || body.length === 0) {
    return null;
  }
  const headingPattern = buildSectionHeadingPattern(headingText);
  const match = headingPattern.exec(body);
  if (!match || match.index === undefined) {
    return null;
  }
  const start = match.index + match[0].length;
  const remaining = body.slice(start);
  const nextHeadingMatch = /^##\s+/imu.exec(remaining);
  const end = nextHeadingMatch && nextHeadingMatch.index !== undefined
    ? start + nextHeadingMatch.index
    : body.length;
  return body.slice(start, end).trim();
}

type Fence = { char: string; len: number } | null;

/**
 * Fenced-code-span tracker. Given the previous fence state and the current
 * line, returns { fence, insideFence } where:
 *   - `fence` is the next state ({ char, len } while open, else null)
 *   - `insideFence` is true when the line's CONTENT is inside a code span
 *     (i.e. a fence line, or a line between an open and its close)
 *
 * CommonMark: an N-marker fence (``` or ~~~) closes only on a line of >= N
 * markers of the SAME char with no info string. This is the single source of
 * truth for the fence readers in this module, issue-refinement-artifact.mts
 * and pr-body-spec.mts, so their anti-spoof layers cannot drift.
 */
export function stepFence(fence: Fence, line: string): { fence: Fence; insideFence: boolean } {
  const openMatch = /^\s*(`{3,}|~{3,})/u.exec(line);
  if (openMatch) {
    const char = openMatch[1][0];
    const len = openMatch[1].length;
    // A closing fence is a bare run of >= N markers of ONLY the opening char
    // (CommonMark: no mixed markers, no info string).
    const isBareRun = new RegExp(`^\\s*${char}+\\s*$`, "u").test(line);
    if (fence === null) {
      return { fence: { char, len }, insideFence: true };
    }
    if (fence.char === char && len >= fence.len && isBareRun) {
      return { fence: null, insideFence: true };
    }
    return { fence, insideFence: true };
  }
  return { fence, insideFence: fence !== null };
}

/** The lines outside a fenced code span, in order. Fence lines are dropped too. */
export function unfencedLines(lines: string[]): string[] {
  let fence: Fence = null;
  return lines.filter((line) => {
    const step = stepFence(fence, line);
    fence = step.fence;
    return !step.insideFence;
  });
}

/** Drop fenced code blocks, so a quoted heading never counts as a section. */
export function stripFencedCode(body: string): string {
  return unfencedLines(body.split(/\r?\n/)).join("\n");
}

/** One heading of any level and the lines up to the next heading. */
export interface Section {
  level: number;
  name: string;
  line: number;
  bodyLines: string[];
}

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
export function normalizeHeadingName(name: string) {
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

/**
 * Flatten a section into a body string that extends past `###` sub-headings
 * by joining the section and every following DEEPER-level section up to the
 * next same-or-shallower heading, so nested checklist items stay visible to
 * consumers that must see ALL of a canonical section's boxes. The optional
 * `skip(index)` predicate drops a matching deeper section and its deeper
 * descendants; the walk then continues.
 */
export function flattenSectionDeep(sections: Section[], startIndex: number, skip: (index: number) => boolean = () => false) {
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
