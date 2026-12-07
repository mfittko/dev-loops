#!/usr/bin/env node
/**
 * check-size-budget
 *
 * Fail-closed PR size/tier budget. This module computes `logicLoc`, resolves the
 * file→tier mapping from `gates.size` config, and emits an outcome
 * (`pass` | `escalate` | `block`) plus the reasons that produced it. The
 * callers (`create-pr.mjs`, `ready-for-review.mjs` and the gate scripts) enforce it.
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
 * outside code/test) cannot be measured, so it blocks rather than silently
 * computing a zero — see `substantiallyUnclassified` below.
 */
import { execFileSync } from "node:child_process";
import { anchorBaseRef } from "../lib/anchor-base-ref.mjs";
import { parseArgs } from "node:util";

import { analyzeDiff, classifyFile, matchesGlob, RUNTIME_PIN_BASENAMES } from "@dev-loops/core/analysis/diff-analyzer";
import { loadDevLoopConfig, resolveClassifyRules } from "@dev-loops/core/config";

import { HOOK_BUNDLE_TARGETS } from "../claude/generate-claude-assets.mjs";
import { isCommentLine } from "./check-comment-discipline.mjs";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { assertPlausibleRef, requireTokenValue } from "../_cli-primitives.mjs";
import { DIFF_ISOLATION_FLAGS } from "../github/write-gate-context.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage: check-size-budget.mjs --base <ref> [--head <ref>] [--waived] [--approved-by <name>]

Fail-closed PR size/tier budget: this script only computes the outcome; its
callers (create-pr.mjs, ready-for-review.mjs) enforce it. Reads gates.size config, computes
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
  --waived              Record that a size-budget waiver was granted for
                         this computation (this flag only feeds the outcome
                         computation)
  --approved-by <name>  Named human approver; REQUIRED for a valid T1-slice
                         waiver (a default or t3 whole-PR waiver needs only --waived)
  --help, -h             Show this help

Output (stdout, JSON):
  {
    "ok": true|false,
    "outcome": "pass"|"escalate"|"block",
    "wholeLogicLoc": 120,
    "waivable": false,
    "t1SliceLoc": 0,
    "tierLogicLoc": { "default": 120, "t1": 0, "t3": 0 },
    "thresholds": { "testDiscount": 0.25, "deletionDiscount": 0.25, "absoluteHardLoc": 2000,
                     "default": { "softLoc": 400, "waiverLoc": 1500 },
                     "t1": null, "t3": null },
    "ambiguous": false,
    "fullDiffMissing": false,
    "configErrorCount": 0,
    "waiver": { "requested": false, "approvedBy": null, "t1Valid": false, "defaultValid": false },
    "reasons": []
  }

${JQ_OUTPUT_USAGE}

Exit codes:
  0  outcome: pass
  1  outcome: escalate or block
  2  Argument/runtime error, or invalid --jq filter`;

const parseError = buildParseError(USAGE);

// Re-exported so the tier-pattern callers keep one glob definition (core owns it).
export { matchesGlob };

function matchesAnyPattern(filePath, patterns) {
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
export function resolveFileTier(filePath, tiers = {}) {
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

export function parseNumstatZ(output) {
  if (typeof output !== "string" || output.length === 0) return [];
  const tokens = output.split("\0");
  const files = [];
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

export function countCommentChangedLinesByFile(diffOutput, removedCounts = new Map()) {
  const counts = new Map();
  if (typeof diffOutput !== "string" || diffOutput.length === 0) return counts;
  // Track the `--- a/` (removed) and `+++ b/` (added) targets separately so a
  // `-` line attributes to the removed-file path and a `+` line to the
  // added-file path. For a whole-file DELETION the added target is `/dev/null`
  // but the removed target still names the file, so its removed comment lines
  // are still discounted (a comment-only file deletion is a comment-only diff).
  let removedFile = null;
  let addedFile = null;
  // `counts` holds all changed comment lines; `removedCounts` the removed subset.
  const bump = (file, text, removed) => {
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
      const p = line.slice(4).trim();
      if (p === "/dev/null" || p.startsWith("b/")) {
        addedFile = p === "/dev/null" ? null : p.replace(/^b\//u, "");
        continue;
      }
    } else if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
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

const DEFAULT_TEST_DISCOUNT = 0.25;
const DEFAULT_DELETION_DISCOUNT = 0.25;
const DEFAULT_ABSOLUTE_HARD_LOC = 2000;
// Exported so a caller that needs the same fallback numbers (e.g. the refiner
// phase-doc size estimate — see plan-file-refine-contract.mjs) uses the exact
// same vocabulary/thresholds instead of a divergent copy. This is the ONLY
// export of the default-tier fallback; `gates.size` config still wins when set.
export const DEFAULT_TIER_DEFAULTS = Object.freeze({ softLoc: 400, waiverLoc: 1500 });
const DEFAULT_PLANNING_BAND_MIN_LOC = 150;

/**
 * Resolved planning-size bounds (PLAN-SIZE-BAND): every planning-time size
 * check (refine-plan-file, spec-lint) reads its numbers from here. `pr create`
 * reads the resolved thresholds through evaluatePrSizeBudget. `null` disables a bound.
 */
export function resolveSizeBounds(config) {
  const tier = config?.gates?.size?.tiers?.default ?? {};
  return {
    softLoc: tier.softLoc === undefined ? DEFAULT_TIER_DEFAULTS.softLoc : tier.softLoc,
    waiverLoc: tier.waiverLoc === undefined ? DEFAULT_TIER_DEFAULTS.waiverLoc : tier.waiverLoc,
    minLoc: config?.gates?.size?.planningBand?.minLoc ?? DEFAULT_PLANNING_BAND_MIN_LOC,
    absoluteHardLoc: config?.gates?.size?.absoluteHardLoc ?? DEFAULT_ABSOLUTE_HARD_LOC,
  };
}
// Fail-closed threshold for the "substantially unclassified" case: the
// shared classifier only recognizes JS/TS as `code` (see diff-analyzer.mjs),
// so a non-JS-source PR (e.g. Ruby) classifies every file `unknown` and would
// otherwise silently compute logicLoc:0 and pass. Majority-unclassified
// changed lines means the budget cannot be measured, full stop.
const UNCLASSIFIED_BLOCK_RATIO = 0.5;

/**
 * Compute the size-budget outcome for one diff. Pure — no git, no config I/O
 * — so fixtures can drive every branch directly.
 *
 * @param {object} input
 * @param {string} [input.nameStatusOutput] — `git diff --name-status` output
 * @param {string} [input.diffOutput] — full unified diff (feeds the change
 *   classifier's ambiguity detection; per-file LOC comes from numstatOutput).
 *   An absent/empty value while nameStatusOutput names a MIXED change is an
 *   unwaivable block: the budget would be computed from incomplete evidence.
 * @param {string} [input.numstatOutput] — `git diff --numstat -z` output
 * @param {{ testDiscount?: number, deletionDiscount?: number, absoluteHardLoc?: number, tiers?: { default?: object, t1?: object, t3?: object } }} [input.sizeConfig]
 * @param {Array<unknown>} [input.configErrors] — `loadDevLoopConfig` errors; non-empty blocks with no waiver
 * @param {boolean} [input.waived] — a size-budget waiver was granted (grant
 *   surface itself is a later phase; this is the computation-facing input)
 * @param {string|null} [input.approvedBy] — named human approver; required
 *   for a valid T1-slice waiver
 * @param {import("@dev-loops/core/analysis/diff-analyzer").ClassifyRules|null} [input.rules] — repository `classify` rules from resolveClassifyRules
 */
export function computeSizeBudget({
  nameStatusOutput = "",
  diffOutput = "",
  numstatOutput = "",
  sizeConfig = {},
  configErrors = [],
  waived = false,
  approvedBy = null,
  rules = null,
} = {}) {
  const testDiscount = typeof sizeConfig?.testDiscount === "number" ? sizeConfig.testDiscount : DEFAULT_TEST_DISCOUNT;
  const deletionDiscount = typeof sizeConfig?.deletionDiscount === "number" ? sizeConfig.deletionDiscount : DEFAULT_DELETION_DISCOUNT;
  const absoluteHardLoc = typeof sizeConfig?.absoluteHardLoc === "number" ? sizeConfig.absoluteHardLoc : DEFAULT_ABSOLUTE_HARD_LOC;
  const tiers = sizeConfig?.tiers ?? {};
  const defaultTier = { ...DEFAULT_TIER_DEFAULTS, ...(tiers.default ?? {}) };
  const t1Tier = tiers.t1 ?? null;
  const t3Tier = tiers.t3 ?? null;

  const diffAnalysis = analyzeDiff({ nameStatusOutput, diffOutput, rules });
  const files = parseNumstatZ(numstatOutput);
  const removedCommentLines = new Map();
  const commentChangedLines = countCommentChangedLinesByFile(diffOutput, removedCommentLines);

  const tierLoc = { default: 0, t1: 0, t3: 0 };
  // Denominator for the unclassified-ratio fail-closed check: source-like
  // changed lines only (code + test + unknown). docs/config/ci/asset are
  // legitimately-zero-LOC categories the classifier already excludes from
  // logicLoc; counting them here would let padding a non-JS-source PR with
  // docs/config dilute the unclassified fraction below the block threshold
  // while wholeLogicLoc stays silently at (or near) 0.
  let sourceChangedLines = 0;
  let unclassifiedChangedLines = 0;
  const unclassifiedPaths = [];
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
    const segments = file.path.replaceAll("\\", "/").split("/");
    const excludedFromLogic = RUNTIME_PIN_BASENAMES.has(segments.pop())
      || file.path.startsWith(".claude/hooks/_vendor/")
      || HOOK_BUNDLE_TARGETS.includes(file.path);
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
  const limitTier = (key) => (allT3 && t3Tier?.[key] !== undefined ? "t3" : "default");
  const limitOf = (key) => (limitTier(key) === "t3" ? t3Tier : defaultTier)[key];
  const unclassifiedRatio = sourceChangedLines > 0 ? unclassifiedChangedLines / sourceChangedLines : 0;
  const substantiallyUnclassified = unclassifiedRatio > UNCLASSIFIED_BLOCK_RATIO || tierPatternDroppedToZero;

  const reasons = [];
  let outcome = "pass";

  const configErrorCount = Array.isArray(configErrors) ? configErrors.length : 0;
  if (configErrorCount > 0) {
    outcome = "block";
    reasons.push(`config errors present (${configErrorCount}) from loadDevLoopConfig; a broken .devloops must not silently weaken the size gate — no waiver possible`);
  }
  if (diffAnalysis.ambiguous) {
    outcome = "block";
    reasons.push("diff is unclassifiable (ambiguous change categories); size budget cannot be computed safely — no waiver possible");
  }
  // Evidence-availability guard, deliberately NOT piggybacking on the angle
  // classifier's `ambiguous` flag: a hunk-less mixed diff now classifies from
  // its T0 surfaces (so `ambiguous` is false) to keep the code-review core in
  // best-effort angle selection, but the size budget needs the FULL diff. When
  // name-status names a mixed change and the full-diff capture is absent, the
  // budget is being computed from incomplete evidence — wholeLogicLoc comes
  // solely from numstat, so an arbitrarily large change can read 0 and pass.
  // Key the unwaivable block on that missing evidence directly.
  if (diffAnalysis.fullDiffMissing) {
    outcome = "block";
    reasons.push("full-diff capture is absent for a mixed diff (the hunk-level analysis could not run); size budget cannot be computed safely — no waiver possible");
  }
  if (substantiallyUnclassified) {
    outcome = "block";
    if (unclassifiedRatio > UNCLASSIFIED_BLOCK_RATIO) {
      reasons.push(
        `substantial unclassified/non-JS source (${Math.round(unclassifiedRatio * 100)}% of source-like changed lines); size budget cannot be computed safely — no waiver possible (SIZE-RUNTIME-PIN-ACCOUNTING); files: ${unclassifiedPaths.slice(0, 5).map((file) => JSON.stringify(file)).join(", ")}${unclassifiedPaths.length > 5 ? ` +${unclassifiedPaths.length - 5} more` : ""}`,
      );
    }
    if (tierPatternDroppedToZero) {
      reasons.push("a configured t1/t3 pattern matched a file whose logic LOC would silently drop to 0 (it classifies outside code/test or is excluded from LOC as a runtime pin, a vendored file under .claude/hooks/_vendor/ or a generated hook mirror); size budget cannot be computed safely — no waiver possible");
    }
  }
  if (wholeLoc > absoluteHardLoc) {
    outcome = "block";
    reasons.push(`whole-PR logic LOC (${wholeLoc}) exceeds absoluteHardLoc (${absoluteHardLoc}); no waiver possible`);
  }

  // Every branch above blocks with no waiver possible; a waiver flag must
  // never read true once one of them has already fired, or a Phase-2
  // consumer keying off waiver.*Valid could mis-record a hard-blocked PR.
  const unwaivableBlock = configErrorCount > 0 || diffAnalysis.ambiguous || diffAnalysis.fullDiffMissing || substantiallyUnclassified || wholeLoc > absoluteHardLoc;

  let t1WaiverValid = false;
  if (t1Tier && typeof t1Tier.sliceHardLoc === "number" && t1SliceLoc > t1Tier.sliceHardLoc) {
    const waiverRequestValid = waived === true && typeof approvedBy === "string" && approvedBy.trim().length > 0;
    t1WaiverValid = waiverRequestValid && !unwaivableBlock;
    if (t1WaiverValid) {
      reasons.push(`T1-slice logic LOC (${t1SliceLoc}) exceeds t1.sliceHardLoc (${t1Tier.sliceHardLoc}); waived by ${approvedBy.trim()}`);
    } else {
      outcome = "block";
      reasons.push(
        waiverRequestValid && unwaivableBlock
          ? `T1-slice logic LOC (${t1SliceLoc}) exceeds t1.sliceHardLoc (${t1Tier.sliceHardLoc}); no waiver possible alongside an unwaivable block`
          : waived === true
            ? `T1-slice logic LOC (${t1SliceLoc}) exceeds t1.sliceHardLoc (${t1Tier.sliceHardLoc}); a T1 waiver requires --approved-by naming a human approver`
            : `T1-slice logic LOC (${t1SliceLoc}) exceeds t1.sliceHardLoc (${t1Tier.sliceHardLoc}); not waived`,
      );
    }
  }

  let defaultWaiverValid = false;
  const waiverLoc = limitOf("waiverLoc");
  const waiverName = `${limitTier("waiverLoc")}.waiverLoc`;
  if (typeof waiverLoc === "number" && wholeLoc > waiverLoc) {
    defaultWaiverValid = waived === true && !unwaivableBlock;
    if (defaultWaiverValid) {
      reasons.push(`whole-PR logic LOC (${wholeLoc}) exceeds ${waiverName} (${waiverLoc}); waived`);
    } else {
      outcome = "block";
      reasons.push(
        waived === true && unwaivableBlock
          ? `whole-PR logic LOC (${wholeLoc}) exceeds ${waiverName} (${waiverLoc}); no waiver possible alongside an unwaivable block`
          : `whole-PR logic LOC (${wholeLoc}) exceeds ${waiverName} (${waiverLoc}); not waived`,
      );
    }
  }

  const softLoc = limitOf("softLoc");
  if (outcome !== "block" && typeof softLoc === "number" && wholeLoc > softLoc) {
    outcome = "escalate";
    reasons.push(`whole-PR logic LOC (${wholeLoc}) exceeds ${limitTier("softLoc")}.softLoc (${softLoc}); escalating review requirements`);
  }

  return {
    ok: outcome === "pass",
    outcome,
    wholeLogicLoc: wholeLoc,
    waivable: outcome === "block" && !unwaivableBlock,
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
    waiver: {
      requested: waived === true,
      approvedBy: typeof approvedBy === "string" && approvedBy.trim().length > 0 ? approvedBy.trim() : null,
      t1Valid: t1WaiverValid,
      defaultValid: defaultWaiverValid,
    },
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
 * scripts/github/write-gate-context.mjs) so the byte-for-byte diff/LOC counts
 * a run produces don't depend on the operator's local git config.
 */
function captureSizeBudgetDiff({ base, head = "HEAD", workingTree = false, repoRoot = process.cwd(), maxBuffer = 64 * 1024 * 1024, paths = [], twoDot = false }) {
  base = anchorBaseRef(base, { repoRoot });
  // workingTree diffs `base` against the working tree (committed plus uncommitted); twoDot lets `base` be a tree (no merge base to take).
  const range = workingTree ? base : `${base}${twoDot ? ".." : "..."}${head}`;
  // `paths` narrows the diff to those files (the PR-own files of a cap fix budget).
  const pathspec = paths.length > 0 ? ["--", ...paths] : [];
  // Shared byte-identical flag set (see captureDiffFromBase in
  // scripts/github/write-gate-context.mjs); this path keeps its own runGit stdio
  // and three captured views below.
  const isolation = DIFF_ISOLATION_FLAGS;
  const runGit = (args) => execFileSync("git", [...isolation, ...args], {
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
      nameStatusOutput: runGit(["diff", "--no-ext-diff", "--name-status", range, ...pathspec]),
      diffOutput: runGit(["diff", "--no-ext-diff", range, ...pathspec]),
      numstatOutput: runGit(["diff", "--no-ext-diff", "--numstat", "-z", range, ...pathspec]),
    };
  } catch (err) {
    throw new Error(`git diff against --base ${JSON.stringify(base)} failed: ${err?.message ?? err}`);
  }
}

/**
 * The ONE shared code path readyForReview() and pre-pr-ready-gate.mjs both
 * call to enforce the size budget (phase 2) — loads `gates.size` config,
 * captures the base...head diff, and runs computeSizeBudget. `base` must
 * already be a locally-resolvable ref (e.g. "origin/main"); like the CLI
 * above, this never runs `git fetch` itself — the caller's checkout/worktree
 * flow is responsible for the base ref being present locally.
 */
export async function evaluatePrSizeBudget({
  base,
  head = "HEAD",
  repoRoot = process.cwd(),
  waived = false,
  approvedBy = null,
  paths = [],
  twoDot = false,
} = {}) {
  const { config, errors: configErrors } = await loadDevLoopConfig({ repoRoot });
  const sizeConfig = config?.gates?.size ?? {};
  const { nameStatusOutput, diffOutput, numstatOutput } = captureSizeBudgetDiff({ base, head, repoRoot, paths, twoDot });
  return computeSizeBudget({ nameStatusOutput, diffOutput, numstatOutput, sizeConfig, configErrors, waived, approvedBy, rules: resolveClassifyRules(config) });
}

/**
 * Synchronous size outcome for `base` against the working tree (committed plus
 * uncommitted), from an already-loaded config. Used by lightweight startup
 * eligibility; evaluatePrSizeBudget stays the three-dot PR reader.
 */
export function evaluateWorkingTreeSizeBudget({ config, base, repoRoot = process.cwd() }) {
  const { nameStatusOutput, diffOutput, numstatOutput } = captureSizeBudgetDiff({ base, workingTree: true, repoRoot });
  return computeSizeBudget({ nameStatusOutput, diffOutput, numstatOutput, sizeConfig: config?.gates?.size ?? {}, rules: resolveClassifyRules(config) });
}

export function parseCheckSizeBudgetCliArgs(argv) {
  const options = { help: false, base: null, head: null, waived: false, approvedBy: null };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      base: { type: "string" },
      head: { type: "string" },
      waived: { type: "boolean" },
      "approved-by": { type: "string" },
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
    if (token.name === "base") { options.base = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "head") { options.head = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "waived") { options.waived = true; continue; }
    if (token.name === "approved-by") { options.approvedBy = requireTokenValue(token, parseError).trim(); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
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

export async function runCli(argv = process.argv.slice(2), { repoRoot = process.cwd() } = {}) {
  const options = parseCheckSizeBudgetCliArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return { ok: true, help: true };
  }
  const result = await evaluatePrSizeBudget({
    base: options.base,
    head: options.head ?? "HEAD",
    repoRoot,
    waived: options.waived,
    approvedBy: options.approvedBy,
  });
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  return result;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 2;
  });
}
