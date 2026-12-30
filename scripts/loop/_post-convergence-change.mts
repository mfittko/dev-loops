// Single source of truth for "did a significant product/test-logic
// change land since the last Copilot review at the round cap". Both
// detect-pr-gate-coordination-state.mjs and copilot-pr-handoff.mjs consume this
// so they agree on the round-cap escape hatch: at the cap, a significant
// post-convergence change reopens a Copilot cycle (rerequest) instead of the
// clean fallback; a doc/comment-only change stays at the clean fallback. A
// compare answer that cannot be used counts as an open change.
//
// It lives in scripts/loop/ (not packages/core) because significance is derived
// from a `gh api .../compare` diff — gh I/O that does not belong in core.
import { classifyFile } from "@dev-loops/core/analysis/diff-analyzer";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { extractReviewCommitSha } from "../_core-helpers.mts";
import { resolveLatestCopilotReview } from "../github/_copilot-body-disposition.mts";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import { COMPARE_FILES_PAGE_CAP, decideDeltaFiles, readCompare, type ComparePayload } from "./_copilot-convergence-carry.mts";

// The latest review comes from the canonical selector, so this probe compares
// from the same review that carried convergence and the body resolver use.
export function getLatestSubmittedCopilotReviewHeadSha(reviews: unknown) {
  // cast: the selector takes a non-array value as an empty list.
  const latest = resolveLatestCopilotReview({ reviews } as Parameters<typeof resolveLatestCopilotReview>[0]).review; // cast: the core function tests for an array.
  const sha = extractReviewCommitSha(latest);
  return typeof sha === "string" && sha.trim().length > 0 ? sha.trim() : null;
}

export function isTrivialDocumentationOnlyPath(filePath: unknown, rules?: any) {
  if (typeof filePath !== "string") return true;
  const trimmed = filePath.trim();
  if (trimmed.length === 0) return true;
  // With repository rules the shared classifier decides, so this agrees with
  // every other classifyFile consumer. Without rules the heuristic below applies.
  if (rules) return classifyFile(trimmed, rules) === "docs";
  const normalized = trimmed.toLowerCase();
  // A code/config/test file hosted under docs/ is NOT trivial documentation:
  // such a change must re-open a post-convergence Copilot round.
  if (normalized.startsWith("docs/")) return classifyFile(normalized) === "docs";
  // Built-in extensionless docs basenames (LICENSE, COPYING, NOTICE, AUTHORS, LICENSE-*).
  if (classifyFile(trimmed) === "docs") return true;
  return normalized.endsWith(".md")
    || normalized.endsWith(".markdown")
    || normalized.endsWith(".mdx")
    || normalized.endsWith(".txt")
    || normalized.endsWith(".rst")
    || normalized.endsWith(".adoc");
}

// Extensions whose comment syntax we can classify with confidence (`//`, `/* */`).
const JS_TS_EXTENSIONS = [".mjs", ".cjs", ".js", ".jsx", ".ts", ".tsx", ".mts", ".cts"];

// Classifies one line's content given the current block-comment state.
// Returns { code, state }: code=true when the line carries anything that is not
// comment/blank; state = inBlockComment AFTER the line.
// Known ceilings (both err toward significance or genuinely-trivial cases only):
//   - a line STARTING with `//` or `/*` inside a string literal is misread as a
//     comment — such a line still has to literally begin with the token, which
//     real code lines almost never do;
//   - a `/*` opener sitting AFTER code on the same line (`foo(); /* start`) is
//     not tracked (we return code=true immediately) — follow-up `*` body lines
//     then read as code → significant, the safe direction.
function classifyLine(content: string, inBlock: boolean) {
  let rest = content;
  let state = inBlock;
  while (true) {
    if (state) {
      const close = rest.indexOf("*/");
      if (close === -1) return { code: false, state: true };
      rest = rest.slice(close + 2);
      state = false;
      continue;
    }
    const trimmed = rest.trim();
    if (trimmed.length === 0) return { code: false, state };
    if (trimmed.startsWith("//")) return { code: false, state };
    if (trimmed.startsWith("/*")) {
      rest = trimmed.slice(2);
      state = true;
      continue;
    }
    // Anything else is code — including a bare `*`-leading line with NO open
    // block observed: generator signatures (`*items() {`) and operator
    // continuations (`* b`) start with `*` and are real code.
    return { code: true, state };
  }
}

// Content-level significance filter. A JS/TS file change is "comment-only"
// when EVERY added/removed line in its patch is blank OR a comment line. Such
// changes (JSDoc/inline-comment tweaks) must NOT reopen a Copilot round past the
// cap. Comment rules:
//   - a line starting with `//` is a comment;
//   - `/*` opens block-comment state, `*/` closes it; state is tracked across
//     ALL patch lines (changed AND context) and RESET at every `@@` hunk header
//     — a block opened before the hunk is unobservable, so a `*`-leading line
//     with no observed opener in the same hunk is treated as CODE (conservative:
//     bare `*` counts as comment ONLY inside an observed open `/* ... */` block).
// Conservative by construction — every ambiguous case returns false (= NOT
// classifiable as comment-only; the file remains subject to the existing
// size/count thresholds, it is NOT auto-escalated to significant):
//   - patch missing (binary / oversized to diff)     → false
//   - extension we cannot classify (non-JS/TS code)  → false
//   - a changed line mixing code + comment           → false
//   - a patch with no parseable added/removed lines  → false
// Input contract: GitHub compare `files[].patch` starts at `@@` and never
// contains `---`/`+++` file headers, so `+`/`-` prefixes are always content
// (`+++counter;` is the real added line `++counter;`, not a header).
// Note: line-scanner heuristic, upgrade to a real tokenizer only if string-literal misreads ever bite.
export function isCommentOnlyFileChange(file: { filename?: unknown; patch?: unknown } | null | undefined) {
  const filename = typeof file?.filename === "string" ? file.filename : "";
  const lower = filename.toLowerCase();
  if (!JS_TS_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    // Not a classifiable code file (or a doc path handled elsewhere) → treat as code.
    return false;
  }
  const patch = file?.patch;
  if (typeof patch !== "string" || patch.length === 0) {
    // No patch (binary / too large) → cannot prove trivial → treat as code.
    return false;
  }
  let sawChangedLine = false;
  let inBlock = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inBlock = false; // hunk boundary: the gap is unobserved → reset state
      continue;
    }
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const marker = line[0];
    const content = line.slice(1);
    if (marker === "+" || marker === "-") {
      sawChangedLine = true;
      const { code, state } = classifyLine(content, inBlock);
      if (code) return false;
      inBlock = state;
    } else {
      // Context line: never classified as changed content, but it advances
      // block-comment state so an opener/closer visible in the hunk is honored.
      inBlock = classifyLine(content, inBlock).state;
    }
  }
  // A patch with zero parseable changed lines is ambiguous → treat as code.
  return sawChangedLine;
}

// The significant-change decision on a compare answer. An answer that cannot be used (no files array,
// a possibly-truncated page, an unnamed entry) is "unreadable".
export function decideSignificantChange(payload: ComparePayload | null, rules?: unknown): "yes" | "no" | "unreadable" {
  const rawFiles = payload?.files;
  if (!Array.isArray(rawFiles) || rawFiles.length >= COMPARE_FILES_PAGE_CAP
    || !rawFiles.every((file) => typeof file?.filename === "string" && file.filename.trim().length > 0)) {
    return "unreadable";
  }
  // Content-aware filter: drop comment/JSDoc-only JS/TS changes BEFORE the
  // existing size/count thresholds so trivial comment fixes no longer reopen a
  // Copilot round past the cap. Doc paths and un-classifiable files fall through
  // unchanged (isCommentOnlyFileChange returns false for them), preserving the
  // prior threshold behavior for everything else.
  const files = rawFiles.filter((file) => !isCommentOnlyFileChange(file));
  if (!files.some((file) => !isTrivialDocumentationOnlyPath(file?.filename, rules))) {
    return "no";
  }
  const totalChangedLines = files.reduce((sum, file) => {
    const changes = Number(file?.changes);
    if (Number.isFinite(changes) && changes > 0) {
      return sum + changes;
    }
    const additions = Number(file?.additions);
    const deletions = Number(file?.deletions);
    const fallback = (Number.isFinite(additions) ? additions : 0) + (Number.isFinite(deletions) ? deletions : 0);
    return sum + (fallback > 0 ? fallback : 0);
  }, 0);
  return totalChangedLines >= 20 || files.length >= 2 ? "yes" : "no";
}

// The merge command's fact: did a significant change land since the last Copilot review? Its trust is
// the carry's: a delta that decideDeltaFiles refuses, or a missing review or head, is "unreadable",
// never "no". A review on the current head is "no": no commit landed after it. A failed read is repeated;
// a refused answer repeats too, so its recovery asks for a new review.
export async function readSignificantChange(
  { repo, pr, currentHeadSha, reviews, rules }: { repo: string; pr: number; currentHeadSha: string; reviews: unknown[]; rules?: unknown },
  runtime: Parameters<typeof readCompare>[1] = {},
): Promise<{ answer: "yes" | "no" } | { answer: "unreadable"; recovery: string }> {
  if (!currentHeadSha) {
    return { answer: "unreadable", recovery: `read the head with \`gh pr view ${pr} --repo ${repo} --json headRefOid\` and re-run the command with it` };
  }
  const requestCommand = (flags = "") => renderCliText(`node <dev-loops-package-root>/scripts/github/request-copilot-review.mjs --repo ${repo} --pr ${pr}${flags}`, { env: runtime.env });
  const base = getLatestSubmittedCopilotReviewHeadSha(reviews);
  if (!base) {
    return { answer: "unreadable", recovery: `request a Copilot review with \`${requestCommand()}\`, then re-run the command after Copilot submits the review` };
  }
  if (base === currentHeadSha) return { answer: "no" };
  const { path, payload } = await readCompare({ repo, base, head: currentHeadSha }, runtime);
  if (payload === null) return { answer: "unreadable", recovery: `check \`gh api ${path}\` and re-run the command` };
  const answer = decideDeltaFiles(payload) === null ? "unreadable" : decideSignificantChange(payload, rules);
  if (answer !== "unreadable") return { answer };
  // The head moved since the last review, so the request may pass the round cap.
  return {
    answer,
    recovery: `request a new Copilot review on the current head with \`${requestCommand(" --force-rerequest-review")}\`, then re-run the command`,
  };
}

export async function detectPostConvergenceSignificantChange(
  { repo, pr, currentHeadSha, reviews, changedFiles, roundCapReached, regularCopilotRounds, rules }: { repo: string; pr: number; currentHeadSha?: string | null; reviews?: unknown; changedFiles?: unknown; roundCapReached?: boolean; regularCopilotRounds?: unknown; rules?: unknown },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild, stderr = process.stderr }: Parameters<typeof readCompare>[1] & { stderr?: { write(text: string): unknown } } = {},
) {
  if (!roundCapReached || !regularCopilotRounds) {
    return false;
  }
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return false;
  }
  if (!currentHeadSha) {
    // No usable current head → nothing to compare, so no gh API request.
    return false;
  }
  const lastReviewedHeadSha = getLatestSubmittedCopilotReviewHeadSha(reviews);
  if (!lastReviewedHeadSha || lastReviewedHeadSha === currentHeadSha) {
    return false;
  }
  const { path, payload, thrown } = await readCompare({ repo, base: lastReviewedHeadSha, head: currentHeadSha }, { env, ghCommand, runChild });
  if (thrown) throw thrown;
  const answer = decideSignificantChange(payload, rules);
  if (answer === "unreadable") {
    stderr.write(`Unusable compare answer; the change is treated as open. Check \`gh api ${path}\` and re-run the command. If the answer lists ${COMPARE_FILES_PAGE_CAP} or more files, a re-run at this head gives the same result; continue with the result of the command.\n`);
  }
  return answer !== "no";
}
