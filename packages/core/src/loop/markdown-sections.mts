/**
 * Shared `## <heading>` markdown-section helpers. A "section" is an H2
 * heading line and everything up to (but not including) the next H2.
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
 * truth for the fence readers in this module and in
 * issue-refinement-artifact.mts, so their anti-spoof layers cannot drift.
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
