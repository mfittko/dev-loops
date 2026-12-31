export const SHELL_RE = /\.sh\s*$/u;

// A comment line, by file kind. Lexical and deliberately simple: JS-family
// lines starting with a comment sigil, shell lines starting with `#` (a
// shebang has no digit after `#` so it never reads as an issue reference).
// ponytail: anchored at line start on purpose. A trailing inline comment
// (issue references after code on the same line) is not scanned; detecting it
// safely means excluding string/URL slash contexts, and agent narration lands
// in own-line comment blocks/JSDoc, so the escape marker + reviewer cover it.
// Shared by scripts/loop/check-comment-discipline.mts and the comment-aware
// logic-LOC discount that scripts/loop/check-size-budget.mts passes it to, fail-closed:
// anything not confidently a comment stays non-comment (counted as logic).
export function isCommentLine(text: string, filePath: string) {
  const t = text.trim();
  if (t.length === 0) return false;
  if (SHELL_RE.test(filePath)) return t.startsWith("#");
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
}
