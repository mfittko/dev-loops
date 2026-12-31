#!/usr/bin/env node
/**
 * check-size-budget
 *
 * Fail-closed PR size/tier budget. This module computes `logicLoc`, resolves the
 * file→tier mapping from `gates.size` config, and emits an outcome
 * (`pass` | `escalate` | `block`) plus the reasons that produced it. The
 * callers (`ready-for-review.mjs` and the gate scripts) enforce a block and
 * surface an escalate; `create-pr.mjs` does not enforce the outcome.
 *
 * `logicLoc = (addedCode - addedComments) + deletionDiscount * (removedCode - removedComments)
 * + testDiscount * test`, summed from the
 * existing diff classifier's per-file category
 * (@dev-loops/core/analysis/diff-analyzer): only files that classify as `code`
 * or `test` contribute — a file classifying as `config`/`docs`/`ci`/`asset`/`unknown`
 * (which already covers lockfiles and other generated/non-review-worthy
 * content) contributes 0, reusing the classifier's own signal rather than
 * re-deriving one. Per SIZE-RUNTIME-PIN-ACCOUNTING, a file whose basename is in
 * `RUNTIME_PIN_BASENAMES` contributes 0 to source counters and `logicLoc`
 * regardless of category. Likewise a vendored file (`.claude/hooks/_vendor/**`) or a
 * generated hook mirror (an exact `HOOK_BUNDLE_TARGETS` path) contributes 0; the hook
 * mirrors' `packages/core` sources still count. A code file's comment lines are its changed lines
 * the comment-discipline guard's shared `isCommentLine` detector recognizes as
 * comments (the comment analogue of `testDiscount`); fail-closed, an
 * ambiguous/unparseable changed line is never a comment and stays logic.
 *
 * The T1-slice LOC is the same computation restricted to files whose path
 * resolves to the `t1` tier (via configured glob patterns) — computed
 * separately from the whole-PR total so a large PR with a small, isolated
 * risk slice does not get penalized for its bulk, and a small PR with an
 * oversize risk slice cannot hide inside an otherwise-small diff.
 *
 * The classifier's `code`/`test` extension coverage is JS/TS-only; a diff
 * whose changed lines are substantially outside that coverage (non-JS
 * source, or a configured t1/t3 pattern matching a file that classifies
 * outside code/test) cannot be measured, so it escalates (size unavailable)
 * rather than silently computing a zero — see `unclassifiedRatio` below.
 */
import { execFileSync } from "node:child_process";
import { anchorBaseRef, isBranchName, normalizeBaseBranch } from "../lib/anchor-base-ref.mts";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";

import { analyzeDiff, classifyFile, decodeGitDiffPathToken, matchesGlob, RUNTIME_PIN_BASENAMES } from "@dev-loops/core/analysis/diff-analyzer";
import { loadDevLoopConfig, resolveClassifyRules, SIZE_DEFAULTS, type ConfigInput } from "@dev-loops/core/config";

import { HOOK_BUNDLE_TARGETS } from "../claude/generate-claude-assets.mts";
import { isCommentLine } from "../lib/comment-line.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { assertPlausibleRef, parseCommandArgs } from "../_cli-primitives.mts";
import { readHeadDevloopsSource } from "../github/_devloops-source.mts";
import { DIFF_ISOLATION_FLAGS } from "../lib/git-delta.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage: check-size-budget.mjs --base <ref> [--head <ref>]

Fail-closed PR size/tier budget: this script only computes the outcome; its
callers (ready-for-review.mjs and the gate scripts) enforce a block and surface
an escalate; create-pr.mjs does not enforce it. Reads gates.size and classify
config from the --base commit (not the checkout), computes
logicLoc = (addedCode - addedComments) + deletionDiscount * (removedCode -
removedComments) + testDiscount * test from the existing diff
classifier (generated/lockfile content excluded via the classifier's own
category signal; a code file's comment-only changed lines are not counted as
logic), resolves each changed file's tier from configured path patterns, and
emits pass | escalate | block.

Required:
  --base <ref>          Git ref to diff against (git diff <ref>...<head>); a bare branch uses origin/<branch> when that commit resolves. Explicit remote refs and revision expressions stay unchanged.

Optional:
  --head <ref>          Git ref for the PR head (default: HEAD)
  --help, -h             Show this help

Output (stdout, JSON):
  {
    "ok": true|false,
    "outcome": "pass"|"escalate"|"block",
    "wholeLogicLoc": 120,
    "t1SliceLoc": 0,
    "tierLogicLoc": { "default": 120, "t1": 0, "t3": 0 },
    "thresholds": { "testDiscount": 0.25, "deletionDiscount": 0.25, "absoluteHardLoc": 2000,
                     "default": { "softLoc": 400, "waiverLoc": 1500 },
                     "t1": null, "t3": null },
    "ambiguous": false,
    "fullDiffMissing": false,
    "configErrorCount": 0,
    "reasons": []
  }

${JQ_OUTPUT_USAGE}

Exit codes:
  0  outcome: pass
  1  outcome: escalate or block
  2  Argument/runtime error, or invalid --jq filter`;

// Re-exported so the tier-pattern callers keep one glob definition (core owns it).
export { matchesGlob };

/** One row of `gates.size.tiers`. */
interface Tier {
  patterns?: string[];
  softLoc?: number | null;
  waiverLoc?: number | null;
  sliceHardLoc?: number;
}

/** The `gates.size` settings. */
interface SizeConfig {
  testDiscount?: number;
  deletionDiscount?: number;
  absoluteHardLoc?: number;
  tiers?: { default?: Tier; t1?: Tier; t3?: Tier };
}

interface SizeInput {
  nameStatusOutput?: string;
  diffOutput?: string;
  numstatOutput?: string;
  sizeConfig?: SizeConfig;
  configErrors?: { message?: string }[];
  rules?: ReturnType<typeof resolveClassifyRules>;
  /** Exact paths that count 0 logic LOC. */
  excludedPaths: readonly string[];
  /** True only for a line that is confidently a comment. */
  isCommentLine: (text: string, filePath: string) => boolean;
}

function matchesAnyPattern(filePath: string, patterns: string[] | undefined) {
  return Array.isArray(patterns) && patterns.some((p) => matchesGlob(filePath, p));
}

/**
 * Resolve a changed file's size-budget tier from `gates.size.tiers`. t1 wins
 * over t3 when a file (implausibly) matches both, since t1 is the risk-slice
 * tier the absolute/slice caps are meant to catch. A file matching neither
 * configured tier's patterns falls through to `default` — the implicit
 * catch-all tier, which is why `tiers.default` carries no `patterns` field
 * of its own.
 */
export function resolveFileTier(filePath: string, tiers: NonNullable<SizeConfig["tiers"]> = {}) {
  if (matchesAnyPattern(filePath, tiers?.t1?.patterns)) return "t1";
  if (matchesAnyPattern(filePath, tiers?.t3?.patterns)) return "t3";
  return "default";
}

// ---------------------------------------------------------------------------
// `git diff --numstat -z` parsing: NUL-separated records give an unambiguous
// per-file added/deleted count without reimplementing hunk-level LOC counting
// (git already computes it). A rename record's third tab-separated field is
// empty, signaling that the next two NUL-separated tokens are the old and new
// paths instead of one; a binary file reports "-" for both counts (mapped to
// 0 — binary content carries no logic-LOC signal, and its diff bytes are not
// reviewable line-by-line anyway).
// ---------------------------------------------------------------------------

export function parseNumstatZ(output: unknown) {
  if (typeof output !== "string" || output.length === 0) return [];
  const tokens = output.split("\0");
  const files: { path: string; added: number; deleted: number }[] = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "") { i += 1; continue; }
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tok);
    if (!m) { i += 1; continue; }
    const [, addedRaw, deletedRaw, rest] = m;
    const added = addedRaw === "-" ? 0 : Number(addedRaw);
    const deleted = deletedRaw === "-" ? 0 : Number(deletedRaw);
    if (rest !== "") {
      files.push({ path: rest, added, deleted });
      i += 1;
    } else {
      // Rename: this record's path is split across the next two NUL-separated
      // tokens (old, new); the new path is what classifyFile/resolveFileTier
      // must see (content lands under the new name).
      const newPath = tokens[i + 2] ?? tokens[i + 1] ?? "";
      if (newPath) files.push({ path: newPath, added, deleted });
      i += 3;
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// Comment-aware logic-LOC discount (comment analogue of testDiscount).
//
// numstat gives only per-file added/deleted COUNTS, not content, so a
// comment-only churn of a code file scores its full line count as logic. This
// walks the unified diff body (already captured for the ambiguity classifier)
// and counts, per file, the CHANGED lines (`+` added and `-` removed) that the
// comment-discipline guard's own lexical `isCommentLine` recognizes as
// comments. computeSizeBudget subtracts that count from a code file's logic
// contribution, so a comments-only diff scores ~0 logic and a diff with real
// code lines is counted exactly as today.
//
// Fail-closed by construction: `isCommentLine` returns false for anything not
// confidently a comment (blank lines, code, ambiguous/unparseable content), so
// an undetected line stays counted as logic and is never discounted. The one
// bounded exception is inherited from the shared detector, not introduced here:
// a JS line whose trimmed text starts with `*` reads as a JSDoc continuation, so
// a rare `*`-led binary-operator continuation is discounted. That is the
// operator-approved lexical rule the comment-discipline guard already applies;
// reusing the same detector keeps one source of truth rather than a divergent,
// stricter copy that would flag the guard's own comments differently.
// ---------------------------------------------------------------------------

export function countCommentChangedLinesByFile(diffOutput: unknown, isCommentLine: SizeInput["isCommentLine"], removedCounts = new Map<string, number>()) {
  const counts = new Map<string, number>();
  if (typeof diffOutput !== "string" || diffOutput.length === 0) return counts;
  // Track the `--- a/` (removed) and `+++ b/` (added) targets separately so a
  // `-` line attributes to the removed-file path and a `+` line to the
  // added-file path. For a whole-file DELETION the added target is `/dev/null`
  // but the removed target still names the file, so its removed comment lines
  // are still discounted (a comment-only file deletion is a comment-only diff).
  let removedFile: string | null = null;
  let addedFile: string | null = null;
  // `counts` holds all changed comment lines; `removedCounts` the removed subset.
  const bump = (file: string | null, text: string, removed?: boolean) => {
    if (!file || !isCommentLine(text, file)) return;
    counts.set(file, (counts.get(file) ?? 0) + 1);
    if (removed) removedCounts.set(file, (removedCounts.get(file) ?? 0) + 1);
  };
  for (const line of diffOutput.split("\n")) {
    // `+++ ` / `--- ` are file headers only when they resolve to a real diff
    // target (`/dev/null` or an `a/`|`b/`-prefixed path); an added/removed
    // source line whose content itself begins with `++`/`--` also matches and
    // must fall through to the changed-line branch, not be read as a header.
    if (line.startsWith("+++ ")) {
      const p = decodeGitDiffPathToken(line.slice(4));
      if (p === "/dev/null" || p.startsWith("b/")) {
        addedFile = p === "/dev/null" ? null : p.replace(/^b\//u, "");
        continue;
      }
    } else if (line.startsWith("--- ")) {
      const p = decodeGitDiffPathToken(line.slice(4));
      if (p === "/dev/null" || p.startsWith("a/")) {
        removedFile = p === "/dev/null" ? null : p.replace(/^a\//u, "");
        continue;
      }
    }
    if (line.startsWith("diff ") || line.startsWith("@@")) continue;
    // A `+`/`-` content line: attribute it to the added/removed file target and
    // count it only when it is a comment line.
    if (line.startsWith("+")) bump(addedFile, line.slice(1));
    else if (line.startsWith("-")) bump(removedFile, line.slice(1), true);
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Pure computation
// ---------------------------------------------------------------------------

// Fail-closed threshold for the "substantially unclassified" case: the
// shared classifier only recognizes JS/TS as `code` (see diff-analyzer.mts),
// so a non-JS-source PR (e.g. Ruby) classifies every file `unknown` and would
// otherwise silently compute logicLoc:0 and pass. Majority-unclassified
// changed lines means the budget cannot be measured, full stop.
const UNCLASSIFIED_BLOCK_RATIO = 0.5;

/**
 * Compute the size-budget outcome for one diff. Pure — no git, no config I/O
 * — so fixtures can drive every branch directly. The caller supplies the
 * excluded paths and the comment-line test.
 *
 * @param {object} input
 * @param {string} [input.nameStatusOutput] — `git diff --name-status` output
 * @param {string} [input.diffOutput] — full unified diff (feeds the change
 *   classifier's ambiguity detection; per-file LOC comes from numstatOutput).
 *   An absent/empty value while nameStatusOutput names a MIXED change is a
 *   block: the budget would be computed from incomplete evidence.
 * @param {string} [input.numstatOutput] — `git diff --numstat -z` output
 * @param {{ testDiscount?: number, deletionDiscount?: number, absoluteHardLoc?: number, tiers?: { default?: object, t1?: object, t3?: object } }} [input.sizeConfig]
 * @param {Array<unknown>} [input.configErrors] — `loadDevLoopConfig` errors; non-empty blocks
 * @param {import("@dev-loops/core/analysis/diff-analyzer").ClassifyRules|null} [input.rules] — repository `classify` rules from resolveClassifyRules
 */
export function computeSizeBudget({
  nameStatusOutput = "",
  diffOutput = "",
  numstatOutput = "",
  sizeConfig = {},
  configErrors = [],
  rules = null,
  excludedPaths,
  isCommentLine,
}: SizeInput) {
  const testDiscount = typeof sizeConfig?.testDiscount === "number" ? sizeConfig.testDiscount : SIZE_DEFAULTS.testDiscount;
  const deletionDiscount = typeof sizeConfig?.deletionDiscount === "number" ? sizeConfig.deletionDiscount : SIZE_DEFAULTS.deletionDiscount;
  const absoluteHardLoc = typeof sizeConfig?.absoluteHardLoc === "number" ? sizeConfig.absoluteHardLoc : SIZE_DEFAULTS.absoluteHardLoc;
  const tiers = sizeConfig?.tiers ?? {};
  const defaultTier: Tier = { ...SIZE_DEFAULTS.tier, ...(tiers.default ?? {}) };
  const t1Tier = tiers.t1 ?? null;
  const t3Tier = tiers.t3 ?? null;

  const diffAnalysis = analyzeDiff({ nameStatusOutput, diffOutput, rules });
  const files = parseNumstatZ(numstatOutput);
  const removedCommentLines = new Map();
  const commentChangedLines = countCommentChangedLinesByFile(diffOutput, isCommentLine, removedCommentLines);

  const tierLoc = { default: 0, t1: 0, t3: 0 };
  // Denominator for the unclassified-ratio fail-closed check: source-like
  // changed lines only (code + test + unknown). docs/config/ci/asset are
  // legitimately-zero-LOC categories the classifier already excludes from
  // logicLoc; counting them here would let padding a non-JS-source PR with
  // docs/config dilute the unclassified fraction below the block threshold
  // while wholeLogicLoc stays silently at (or near) 0.
  let sourceChangedLines = 0;
  let unclassifiedChangedLines = 0;
  const unclassifiedPaths: string[] = [];
  // A configured t1/t3 pattern is an explicit operator signal that a path is
  // risk-slice/relaxed-tier; a matching file that classifies outside
  // code/test, or is excluded from LOC (a runtime pin, a vendored file or a generated hook mirror), still drops its LOC to 0 (docs/config/ci/asset/unknown all excluded
  // above), which would silently defeat that signal rather than the intended
  // "code the classifier does not recognize" gap.
  let tierPatternDroppedToZero = false;
  const tierPatterns = [...(tiers.t1?.patterns ?? []), ...(tiers.t3?.patterns ?? [])];
  for (const file of files) {
    const category = classifyFile(file.path, rules);
    const changedLines = file.added + file.deleted;
    const excludedFromLogic = RUNTIME_PIN_BASENAMES.has(file.path.split("/").pop() ?? "")
      || file.path.startsWith(".claude/hooks/_vendor/")
      || excludedPaths.includes(file.path);
    if (!excludedFromLogic && category === "unknown") {
      sourceChangedLines += changedLines;
      unclassifiedChangedLines += changedLines;
      if (changedLines > 0) unclassifiedPaths.push(file.path);
    } else if (!excludedFromLogic && (category === "code" || category === "test")) {
      sourceChangedLines += changedLines;
    }
    let logic = 0;
    if (!excludedFromLogic && category === "code") {
      // Comment-aware: discount changed lines the comment-discipline detector
      // recognizes as comments, clamped per side (added, removed) so a diff-body vs
      // numstat count skew can never produce negative logic or discount more
      // than the file changed. A file with no detected comment lines discounts
      // nothing for comments, but its removed lines still weigh deletionDiscount
      // (deleting code is cheap to review).
      const totalComments = commentChangedLines.get(file.path) ?? 0;
      const removedComments = Math.min(removedCommentLines.get(file.path) ?? 0, file.deleted);
      const addedComments = Math.min(totalComments - (removedCommentLines.get(file.path) ?? 0), file.added);
      logic = (file.added - addedComments) + deletionDiscount * (file.deleted - removedComments);
    } else if (!excludedFromLogic && category === "test") logic = testDiscount * changedLines;
    else {
      if (changedLines > 0 && matchesAnyPattern(file.path, tierPatterns)) tierPatternDroppedToZero = true;
      continue; // docs/config/ci/asset/unknown excluded — covers generated/lockfile content
    }
    const tier = resolveFileTier(file.path, tiers);
    tierLoc[tier] += logic;
  }
  // Round each tier's unrounded subtotal once, then derive wholeLogicLoc as
  // the SUM of the rounded tiers rather than independently rounding the
  // unrounded total — otherwise fractional per-tier subtotals (testDiscount
  // applied per test file) can round down to 0 in each tier while their sum
  // rounds up to 1, leaving the reported breakdown unable to reconcile with
  // wholeLogicLoc. Summing the already-rounded tiers keeps the breakdown
  // additive by construction.
  const tierLogicLoc = {
    default: Math.round(tierLoc.default),
    t1: Math.round(tierLoc.t1),
    t3: Math.round(tierLoc.t3),
  };
  const wholeLoc = tierLogicLoc.default + tierLogicLoc.t1 + tierLogicLoc.t3;
  const t1SliceLoc = tierLogicLoc.t1;
  // The t3 thresholds replace the default ones only when every logic LOC sits in
  // t3; one default or t1 LOC puts the whole diff back on the default tier. Decided
  // on the unrounded subtotals so a sub-0.5 default contribution is not rounded away.
  const allT3 = tierLoc.t3 > 0 && tierLoc.default === 0 && tierLoc.t1 === 0;
  const limitTier = (key: "softLoc" | "waiverLoc") => (allT3 && t3Tier?.[key] !== undefined ? "t3" : "default");
  const limitOf = (key: "softLoc" | "waiverLoc") => (limitTier(key) === "t3" ? t3Tier : defaultTier)?.[key];
  const unclassifiedRatio = sourceChangedLines > 0 ? unclassifiedChangedLines / sourceChangedLines : 0;

  const reasons: string[] = [];
  let outcome = "pass";

  const configErrorCount = Array.isArray(configErrors) ? configErrors.length : 0;
  if (configErrorCount > 0) {
    outcome = "block";
    reasons.push(`config errors present (${configErrorCount}) from loadDevLoopConfig; a broken .devloops must not silently weaken the size gate: ${configErrors.map((e) => e?.message ?? e).join(" | ")}`);
  }
  if (diffAnalysis.ambiguous) {
    outcome = "block";
    reasons.push("diff is unclassifiable (ambiguous change categories); size budget cannot be computed safely");
  }
  // Evidence-availability guard, deliberately NOT piggybacking on the angle
  // classifier's `ambiguous` flag: a hunk-less mixed diff now classifies from
  // its T0 surfaces (so `ambiguous` is false) to keep the code-review core in
  // best-effort angle selection, but the size budget needs the FULL diff. When
  // name-status names a mixed change and the full-diff capture is absent, the
  // budget is being computed from incomplete evidence — wholeLogicLoc comes
  // solely from numstat, so an arbitrarily large change can read 0 and pass.
  // Key the block on that missing evidence directly.
  if (diffAnalysis.fullDiffMissing) {
    outcome = "block";
    reasons.push("full-diff capture is absent for a mixed diff (the hunk-level analysis could not run); size budget cannot be computed safely");
  }
  // A t1/t3 pattern that drops to zero is an evidence failure: it stays a block.
  if (tierPatternDroppedToZero) {
    outcome = "block";
    reasons.push("a configured t1/t3 pattern matched a file whose logic LOC would silently drop to 0 (it classifies outside code/test or is excluded from LOC as a runtime pin, a vendored file under .claude/hooks/_vendor/ or a generated hook mirror); size budget cannot be computed safely");
  }

  // Every size crossing below takes the one escalate path; an operator clears
  // it with a fresh head-pinned merge approval (MERGE-ASK-APPROVAL).
  let escalated = false;
  if (unclassifiedRatio > UNCLASSIFIED_BLOCK_RATIO) {
    escalated = true;
    reasons.push(
      `size unavailable: substantial unclassified/non-JS source (${Math.round(unclassifiedRatio * 100)}% of source-like changed lines); the budget cannot be measured (SIZE-RUNTIME-PIN-ACCOUNTING); files: ${unclassifiedPaths.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${unclassifiedPaths.length > 5 ? ` +${unclassifiedPaths.length - 5} more` : ""}`,
    );
  }
  if (wholeLoc > absoluteHardLoc) {
    escalated = true;
    reasons.push(`whole-PR logic LOC (${wholeLoc}) exceeds absoluteHardLoc (${absoluteHardLoc}); escalating review requirements`);
  }
  if (t1Tier && typeof t1Tier.sliceHardLoc === "number" && t1SliceLoc > t1Tier.sliceHardLoc) {
    escalated = true;
    reasons.push(`T1-slice logic LOC (${t1SliceLoc}) exceeds t1.sliceHardLoc (${t1Tier.sliceHardLoc}); escalating review requirements`);
  }
  const waiverLoc = limitOf("waiverLoc");
  if (typeof waiverLoc === "number" && wholeLoc > waiverLoc) {
    escalated = true;
    reasons.push(`whole-PR logic LOC (${wholeLoc}) exceeds ${limitTier("waiverLoc")}.waiverLoc (${waiverLoc}); escalating review requirements`);
  }
  const softLoc = limitOf("softLoc");
  if (typeof softLoc === "number" && wholeLoc > softLoc) {
    escalated = true;
    reasons.push(`whole-PR logic LOC (${wholeLoc}) exceeds ${limitTier("softLoc")}.softLoc (${softLoc}); escalating review requirements`);
  }
  if (escalated && outcome !== "block") outcome = "escalate";

  return {
    ok: outcome === "pass",
    outcome,
    wholeLogicLoc: wholeLoc,
    t1SliceLoc,
    tierLogicLoc,
    thresholds: {
      testDiscount,
      deletionDiscount,
      absoluteHardLoc,
      default: { softLoc: defaultTier.softLoc ?? null, waiverLoc: defaultTier.waiverLoc ?? null },
      t1: t1Tier ? { sliceHardLoc: t1Tier.sliceHardLoc ?? null } : null,
      t3: t3Tier ? { softLoc: t3Tier.softLoc ?? null, waiverLoc: t3Tier.waiverLoc ?? null } : null,
    },
    ambiguous: diffAnalysis.ambiguous,
    fullDiffMissing: diffAnalysis.fullDiffMissing,
    configErrorCount,
    // Unknown-category files with changed lines; the light-track floor of resolveGateDispatchMode reads this list.
    unclassifiedPaths,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Git capture + CLI
// ---------------------------------------------------------------------------

/**
 * Capture the three diff views this check needs against `${base}...${head}`:
 * name-status + full diff (feed the shared classifier's ambiguity check) and
 * `--numstat -z` (feeds per-file LOC — see parseNumstatZ). Isolated from
 * ambient git config the same way captureDiffFromBase is (see
 * scripts/lib/git-delta.mjs) so the byte-for-byte diff/LOC counts
 * a run produces don't depend on the operator's local git config.
 */
function captureSizeBudgetDiff({ base, head = "HEAD", workingTree = false, repoRoot = process.cwd(), maxBuffer = 64 * 1024 * 1024 }: { base: string; head?: string; workingTree?: boolean; repoRoot?: string; maxBuffer?: number }) {
  base = anchorBaseRef(base, { repoRoot });
  // workingTree diffs `base` against the working tree (committed plus uncommitted).
  const range = workingTree ? base : `${base}...${head}`;
  // Shared byte-identical flag set (see captureDiffFromBase in
  // scripts/lib/git-delta.mjs); this path keeps its own runGit stdio
  // and three captured views below.
  const isolation = DIFF_ISOLATION_FLAGS;
  const runGit = (args: string[]) => execFileSync("git", [...isolation, ...args], { // spawn-timeout:allow local git diff, bounded by maxBuffer; a timeout would add a refusal
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer,
    env: gitEnvNoDirOverrides(),
    // Explicit stdio so a git WARNING on stderr (e.g. a deprecated ambient
    // GIT_CONFIG_* override) never leaks onto the calling CLI's own stderr —
    // execFileSync's stderr is only captured into the thrown error's
    // `.message` on a non-zero exit when piped like this; without an
    // explicit stdio, Node lets a clean-exit child's stderr write straight
    // through to the parent, corrupting a caller's machine-parseable JSON
    // (e.g. pre-pr-ready-gate.mjs's error-path emits the result to stderr).
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    return {
      nameStatusOutput: runGit(["diff", "--no-ext-diff", "--name-status", range]),
      diffOutput: runGit(["diff", "--no-ext-diff", range]),
      numstatOutput: runGit(["diff", "--no-ext-diff", "--numstat", "-z", range]),
    };
  } catch (err) {
    throw new Error(`git diff against --base ${JSON.stringify(base)} failed: ${(err as Error | undefined)?.message ?? err}`);
  }
}

/**
 * `.devloops` and `.pi/dev-loop/defaults` as the base commit holds them, so a
 * head, dirty or other-branch checkout cannot change the limits. A file the base
 * does not hold adds no layer; an unreadable or invalid one is an error, with no
 * disk fallback.
 */
async function loadBaseSizeConfig({ base, repoRoot }: { base: string; repoRoot: string }) {
  const ref = anchorBaseRef(base, { repoRoot });
  const errors: { message: string; layer?: string; unknownKeysOnly?: boolean }[] = [];
  const layer = (baseName: string) => {
    const source = readHeadDevloopsSource(repoRoot, ref, baseName);
    if (source.ok) return { raw: source.raw ?? null, path: source.path };
    errors.push({ message: `${baseName} could not be read` });
    return { raw: null };
  };
  const loaded = await loadDevLoopConfig({ repoRoot, devloopsOverride: layer(".devloops"), defaultsOverride: layer(".pi/dev-loop/defaults") });
  errors.push(...loaded.errors);
  const branch = normalizeBaseBranch(base);
  let followUp = "";
  // An object id (the PR's recorded base) moves only with the PR head; only a remote-tracking ref of origin is updated by a fetch.
  if (FULL_HEAD_SHA_RE.test(branch)) followUp = ", then integrate the base into the PR head";
  else if (/^(?:refs\/remotes\/)?origin\//u.test(ref) && isBranchName(branch, { allowSlash: true })) followUp = `, then run \`git fetch origin ${branch}\``;
  const describe = (e: (typeof errors)[number]) => {
    // The toolchain's own defaults: no change on the base branch clears them.
    if (e.layer === "extensionDefaults") return e.message;
    const recovery = e.unknownKeysOnly
      ? "for a new key, integrate the base into the PR head or update dev-loops; for a removed key, delete it from the file on the base branch"
      // A merged-layer error names no file.
      : e.layer === "merged" ? "fix .devloops or .pi/dev-loop/defaults on the base branch" : "fix the file on the base branch";
    return `base config at ${ref}: ${e.message}; ${recovery}${followUp}`;
  };
  return { config: loaded.config, errors: errors.map((e) => ({ message: describe(e) })) };
}

/**
 * The ONE shared code path readyForReview() and pre-pr-ready-gate.mjs both
 * call to enforce the size budget (phase 2) — captures the base...head diff,
 * loads `gates.size` and `classify` from the base, and runs computeSizeBudget.
 * `base` must already be a locally-resolvable ref (e.g. "origin/main"); like the
 * CLI above, this never runs `git fetch` itself — the caller's checkout/worktree
 * flow is responsible for the base ref being present locally.
 */
export async function evaluatePrSizeBudget({
  base,
  head = "HEAD",
  repoRoot = process.cwd(),
}: { base: string; head?: string; repoRoot?: string }) {
  // The diff runs first: an unresolvable base throws here, before any config read.
  const { nameStatusOutput, diffOutput, numstatOutput } = captureSizeBudgetDiff({ base, head, repoRoot });
  const { config, errors: configErrors } = await loadBaseSizeConfig({ base, repoRoot });
  const sizeConfig: SizeConfig = config?.gates?.size ?? {};
  return computeSizeBudget({ nameStatusOutput, diffOutput, numstatOutput, sizeConfig, configErrors, rules: resolveClassifyRules(config), excludedPaths: HOOK_BUNDLE_TARGETS, isCommentLine });
}

/**
 * Synchronous size outcome for `base` against the working tree (committed plus
 * uncommitted), from an already-loaded config. Used by lightweight startup
 * eligibility; evaluatePrSizeBudget stays the three-dot PR reader.
 */
export function evaluateWorkingTreeSizeBudget({ config, base, repoRoot = process.cwd() }: { config?: ConfigInput; base: string; repoRoot?: string }) {
  const { nameStatusOutput, diffOutput, numstatOutput } = captureSizeBudgetDiff({ base, workingTree: true, repoRoot });
  return computeSizeBudget({ nameStatusOutput, diffOutput, numstatOutput, sizeConfig: config?.gates?.size ?? {}, rules: resolveClassifyRules(config), excludedPaths: HOOK_BUNDLE_TARGETS, isCommentLine });
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, base: { type: "string" }, head: { type: "string" } };

interface Options extends OutputOptions {
  base?: string | null;
  head?: string | null;
}

interface Seams {
  repoRoot?: string;
}

type Payload = ReturnType<typeof computeSizeBudget>;

export function parseCheckSizeBudgetCliArgs(argv: readonly string[]) {
  const parseError = buildParseError(USAGE);
  const options: Options = { base: null, head: null, help: false, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (options.help) return options;
  options.base = options.base?.trim();
  options.head = options.head?.trim();
  if (!options.base) throw parseError("check-size-budget requires --base <ref>");
  // Same denylist rationale as normalizeBaseRef in scripts/lib/git-delta.mjs: the
  // git call runs via execFileSync's argv array (no shell), so this only
  // needs to reject shapes that are unsafe/malformed for OUR "<base>...<head>"
  // construction, not enumerate every valid git revision grammar. --head feeds
  // the identical range construction, so it gets the same denylist.
  assertPlausibleRef(options.base, "--base", parseError);
  if (options.head) assertPlausibleRef(options.head, "--head", parseError);
  return options;
}

const SHELL: CommandShell<Options, Payload, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCheckSizeBudgetCliArgs,
  operate: ({ base, head }, { repoRoot = process.cwd() }) => evaluatePrSizeBudget({ base: base ?? "", head: head ?? "HEAD", repoRoot }),
  argumentExit: 2,
  errorExit: () => 2,
  formatError: (error) => formatCliError(error, { usage: USAGE }),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
