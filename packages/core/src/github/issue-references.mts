// Issue references in a Markdown body: closing keywords and slice lines. Gate coordination, the PR
// body rules and the closing-reference guard read through this module. `closingRefs` in
// scripts/loop/_slice-linkage.mts is a separate repository-aware reader that also accepts issue URLs;
// the merge command, startup and the review context use it.
import { stepFence } from "../loop/markdown-sections.mts";

/**
 * GitHub's accepted closing-keyword issue references (close/closes/closed,
 * fix/fixes/fixed, resolve/resolves/resolved), case-insensitive, followed by
 * `#N` or the cross-repo `owner/repo#N` form. Required linkage on the PR body:
 * five lightweight PRs merged without this and none auto-closed their issue.
 */
export const CLOSING_ISSUE_REFERENCE_PATTERN =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/giu;

// `bareOnly` skips `owner/repo#N`: its number may belong to another repository.
export function extractClosingIssueNumbers(body: string, { bareOnly = false } = {}) {
  const text = stripFencesAndCodeSpans(body);
  const seen = new Set<number>();
  const numbers: number[] = [];
  for (const match of text.matchAll(CLOSING_ISSUE_REFERENCE_PATTERN)) {
    if (bareOnly && match[0].includes("/")) continue;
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
  // A `Closes #N` line quoted inside a ```fenced``` example (e.g. a PR-template
  // sample) must not spoof the gate. A fenced line stays as a blank line, so it
  // still ends the block before it.
  let fence: Parameters<typeof stepFence>[0] = null;
  const unfenced = body.split("\n").map((line) => {
    const step = stepFence(fence, line);
    fence = step.fence;
    return step.insideFence ? "" : line;
  });
  // Inline `code` spans don't auto-close on GitHub either: blank out any
  // backtick-run-delimited span (equal-length runs pair, so ``a `b` c`` works).
  // A lost closing line is not safe: the gate then reads the PR as issue-less.
  // shortcut: blank lines, fences, headings and list items end a block; use a
  // CommonMark parser if another block form hides a reference.
  return unfenced
    .join("\n")
    .split(BLOCK_BORDER)
    .map((block) => block.replace(/(`+)[\s\S]*?\1/gu, " "))
    .join("\n");
}

// The newline before a blank line, a heading or a list item, and the one after a heading.
const BLOCK_BORDER =
  /\n(?=[ \t\r]*$| {0,3}#{1,6}[ \t]|[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t])|(?<=^ {0,3}#{1,6}[ \t][^\n]*)\n/mu;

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
