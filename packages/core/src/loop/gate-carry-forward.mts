/**
 * Gate carry-forward: a pure, fail-closed seam that decides whether an angle's
 * verdict recorded at head A (clean only) may be CARRIED FORWARD
 * to head B without re-running that angle's reviewer.
 *
 * Motivation: fresh-context-per-head re-fans ALL gate angles on every head bump,
 * even when the delta between the two heads provably cannot affect most angles
 * (e.g. a doc-only follow-up commit cannot change what a code-correctness angle
 * would find). Carry-forward lets the gate reuse the prior clean verdict for
 * such angles — but ONLY when it is provably safe. An angle with open findings
 * never carries: it re-runs at the new head and re-checks them there.
 *
 * FAIL-CLOSED is paramount. An angle carries forward ONLY when its prior verdict
 * is clean AND EVERY changed file in
 * the delta A..B is provably OUTSIDE that angle's declared review surface. The
 * default in every uncertain case (an ineligible prior verdict — e.g.
 * "findings_present", "blocked" or missing, empty/unavailable delta, an unclassifiable file, an angle with no
 * declared surface, a mandatory / always-run angle) is MUST-RE-RUN. Carry-forward
 * never fabricates a verdict: the caller records the carried clean verdict with provenance pointing at the
 * PRIOR head's reviewer (that reviewer genuinely reviewed this angle's surface,
 * which the delta did not touch), clearly marked as carried — see
 * skills/docs/gate-review-sub-loop-contract.md and write-gate-findings-log.mjs's
 * `carriedFromHead` provenance field.
 *
 * The angle -> review-surface mapping is DERIVED from the single source of truth
 * for change-category -> angle relevance (CATEGORY_ANGLE_MAP in
 * ../analysis/change-classifier.mts) so the two never drift: an angle's review
 * surface is exactly the set of file "surface kinds" whose change could, under the
 * existing dynamic-angle rules, implicate that angle. File classification reuses
 * classifyFile() from the diff analyzer (the same classifier dynamic angle
 * resolution already trusts).
 *
 * This module is intentionally pure and side-effect free.
 */

import { classifyFile, isDevLoopConfigSourcePath } from "../analysis/diff-analyzer.mts";
import { ALWAYS_INCLUDE, CATEGORY_ANGLE_MAP } from "../analysis/change-classifier.mts";

/**
 * File surface kind (classifyFile output) -> the change categories a change of
 * that kind can produce. A code file can be either a logic change or a
 * comment-only change; the other kinds each map to their single `_ONLY` category.
 * "unknown" is intentionally ABSENT: an unclassifiable file is treated as
 * touching EVERY angle's surface (fail-closed), so it never appears here.
 *
 * RENAME_ONLY is not a file kind — a renamed file still classifies by its
 * destination path's kind, so the destination kind's own categories already
 * implicate the right angles (a renamed code file -> code -> LOGIC_CHANGE, a
 * renamed doc -> docs -> DOCS_ONLY). Folding RENAME_ONLY into every kind would
 * over-attribute code angles to a doc-only delta and defeat the primary
 * carry-forward case, so it is deliberately omitted here. A destination-kind
 * classification alone, though, misses what the RENAME itself implicates (a
 * moved doc can break a link; a moved test/code file shifts scope /
 * contract-surface). Rename detection therefore lives at the DELTA layer: the
 * CLI notices any rename/copy row and forces {@link RENAME_ONLY_ANGLES} to
 * re-run for that run (fail-closed), instead of encoding a phantom "rename" file
 * kind here.
 */
const KIND_TO_CATEGORIES: Record<string, (keyof typeof CATEGORY_ANGLE_MAP)[]> = {
  // A docs file is PROSE_PRESENT when it lands on the prose surface, so
  // deslop's carry-forward surface is the `docs` kind (a non-docs delta never
  // re-runs a clean deslop verdict).
  docs: ["DOCS_ONLY", "PROSE_PRESENT"],
  config: ["CONFIG_ONLY"],
  test: ["TEST_ONLY"],
  ci: ["CI_ONLY"],
  code: ["LOGIC_CHANGE", "COMMENT_ONLY"],
};

/**
 * The angles a pure rename implicates (CATEGORY_ANGLE_MAP[RENAME_ONLY]), minus
 * any always-run angle (already never carried). A delta containing ANY rename
 * forces these to re-run — a rename's effect (moved doc breaking a link, moved
 * test/code shifting scope/contract-surface) is not captured by classifying the
 * destination path alone. Derived from the single source of truth so it never
 * drifts from the dynamic-angle rules.
 */
export const RENAME_ONLY_ANGLES: string[] = (CATEGORY_ANGLE_MAP.RENAME_ONLY ?? []).filter(
  (angle) => !ALWAYS_INCLUDE.has(angle),
);

/**
 * Carry-only surfaces for angles that get no kind through KIND_TO_CATEGORIES. The
 * SOLID entries stay out of CATEGORY_ANGLE_MAP so dynamic resolution does not
 * select them. threat-model also covers config and ci files that can route credentials to
 * workflow output.
 */
const CARRY_ONLY_SURFACE_KINDS: Record<string, string[]> = {
  "threat-model": ["code", "config", "ci"],
  srp: ["code", "test"],
  soc: ["code", "test"],
  ocp: ["code", "test"],
  lsp: ["code", "test"],
  isp: ["code", "test"],
  dip: ["code", "test"],
};

/**
 * angle -> Set<surface kind>: an angle's review surface is the set of file kinds
 * whose change could implicate it, inverted from CATEGORY_ANGLE_MAP via
 * KIND_TO_CATEGORIES; angles with no derived surface take their kinds from
 * CARRY_ONLY_SURFACE_KINDS. Built once at module load. ALWAYS_INCLUDE angles are NOT
 * given a kinds surface here — they always re-run (handled in angleReviewSurface).
 */
const ANGLE_SURFACE_KINDS: Map<string, Set<string>> = (() => {
  const map = new Map<string, Set<string>>();
  for (const [kind, categories] of Object.entries(KIND_TO_CATEGORIES)) {
    for (const category of categories) {
      for (const angle of CATEGORY_ANGLE_MAP[category] ?? []) {
        if (ALWAYS_INCLUDE.has(angle)) continue;
        if (!map.has(angle)) map.set(angle, new Set());
        // The line above sets the entry.
        map.get(angle)!.add(kind);
      }
    }
  }
  for (const [angle, kinds] of Object.entries(CARRY_ONLY_SURFACE_KINDS)) {
    if (!map.has(angle)) map.set(angle, new Set(kinds));
  }
  return map;
})();

type AngleReviewSurface =
  | { kind: "always" }
  | { kind: "unknown" }
  | { kind: "kinds"; kinds: Set<string> };

/**
 * Resolve an angle's declared review surface (the pure angle -> surface mapping).
 * `angle` is matched trim+lowercase against ALL THREE lookups below (the
 * hardcoded ALWAYS_INCLUDE set, the caller-supplied `alwaysRerun` set, and the
 * `kinds` map) — deliberately: this makes a case/whitespace-drifted name (e.g.
 * "Correctness", "PR-Description") resolve the SAME surface as its canonical
 * form, rather than falling through to `{ kind: "unknown" }`. That is a
 * decision-affecting default: a case-drifted MAPPED angle now becomes
 * carry-forward-eligible (via `resolveAngleCarryForward`) where an unnormalized
 * lookup would have fail-closed it as unknown.
 *
 * - ALWAYS_INCLUDE angles (gate-evidence, renderer-security, pr-description) plus
 *   any explicit alwaysRerun angle -> `{ kind: "always" }`. These review a surface
 *   we cannot fully bound from the file delta alone (e.g. pr-description also
 *   depends on the PR body, which is not a changed FILE), so they NEVER carry
 *   forward.
 * - A mapped angle -> `{ kind: "kinds", kinds }` (the file kinds that implicate it).
 * - An unmapped / unknown angle -> `{ kind: "unknown" }` (fail-closed: never carry).
 *
 * @param {string} angle
 * @param {{ alwaysRerun?: Iterable<string> }} [options]
 * @returns {AngleReviewSurface}
 */
export function angleReviewSurface(angle: unknown, { alwaysRerun }: { alwaysRerun?: Iterable<string> } = {}): AngleReviewSurface {
  // Normalized ONCE here (trim+lowercase) so every caller — the hardcoded
  // ALWAYS_INCLUDE check below, the configured alwaysRerun match, and the
  // kinds lookup — agrees on one predicate regardless of whether the caller
  // pre-lowercases (consolidate-fanin.mjs does; write-gate-context.mjs's
  // mandatory-angle refusal does not, and must not have to).
  const name = typeof angle === "string" ? angle.trim().toLowerCase() : "";
  if (name.length === 0) return { kind: "unknown" };
  if (ALWAYS_INCLUDE.has(name)) return { kind: "always" };
  if (alwaysRerun) {
    const normalized = new Set([...alwaysRerun].map((entry) => String(entry).trim().toLowerCase()));
    if (normalized.has(name)) return { kind: "always" };
  }
  const kinds = ANGLE_SURFACE_KINDS.get(name);
  if (!kinds || kinds.size === 0) return { kind: "unknown" };
  return { kind: "kinds", kinds: new Set(kinds) };
}

// The only per-angle prior verdict eligible to carry forward. An angle with open
// findings (findings_present) re-runs at the new head and re-checks them there
// (ADR 0064 as amended). Any other value (e.g. "blocked", undefined, a typo)
// fails closed to must-re-run.
const CARRY_FORWARD_ELIGIBLE_VERDICTS = new Set(["clean"]);

/**
 * Pure, deterministic, FAIL-CLOSED carry-forward decision for a single angle.
 *
 * Given a prior clean verdict recorded at head A, the changed files of the
 * delta A..B, and the angle's declared review surface, decide whether that
 * verdict may be carried forward to head B (carryForward: true) or the angle
 * MUST re-run (carryForward: false). Defaults to must-re-run in every
 * uncertain case, and always for a findings_present angle.
 *
 * @param {object} input
 * @param {string} input.angle
 * @param {AngleReviewSurface} [input.angleSurface] — the angle's declared surface;
 *   derived from {@link angleReviewSurface} when omitted.
 * @param {string[]} input.changedFiles — repo-relative paths changed between head
 *   A and head B (the delta, NOT the full PR diff against base). For a base-move
 *   re-gate the caller passes the MAIN-RELATIVE incremental delta: files changed
 *   since head A whose head-B content is genuinely PR-own (differs from
 *   origin/main), NOT the raw two-dot A..B delta — so an integrate-only base-move
 *   that only replays already-merged main commits contributes an empty delta.
 * @param {string} input.prevVerdict — the angle's verdict at head A. Only "clean"
 *   is carry-forward-eligible; anything else (e.g. "findings_present",
 *   "blocked", missing) is not.
 * @param {boolean} [input.deltaComplete=false] — the caller PROVES `changedFiles`
 *   is the complete, successfully-computed delta (git succeeded and, for a
 *   base-move, the main-relative reduction ran). Only then does an EMPTY delta
 *   mean "nothing PR-own changed" and carry forward; without the proof an empty
 *   delta is indistinguishable from an unavailable one and still fails closed.
 * @param {import("../analysis/diff-analyzer.mts").ClassifyRules|null} [input.rules] — repository
 *   classification rules passed to classifyFile for each changed file.
 * @returns {{ carryForward: boolean, reason: string }}
 */
export function resolveAngleCarryForward({ angle, angleSurface, changedFiles, prevVerdict, deltaComplete = false, rules }: {
  angle: string;
  angleSurface?: AngleReviewSurface;
  changedFiles?: string[] | null;
  prevVerdict?: string | null;
  deltaComplete?: boolean;
  rules?: Parameters<typeof classifyFile>[1];
}): { carryForward: boolean; reason: string } {
  // `has` is the check; a missing verdict is not in the set.
  if (!CARRY_FORWARD_ELIGIBLE_VERDICTS.has(prevVerdict as string)) {
    return {
      carryForward: false,
      reason: `prior verdict is ${JSON.stringify(prevVerdict ?? null)}, not carry-forward-eligible (only clean carries)`,
    };
  }
  const surface = angleSurface ?? angleReviewSurface(angle);
  if (surface.kind === "always") {
    return { carryForward: false, reason: "angle always re-runs (mandatory / always-include surface)" };
  }
  if (surface.kind === "unknown") {
    return { carryForward: false, reason: "angle has no declared review surface (fail-closed)" };
  }
  if (!Array.isArray(changedFiles)) {
    return { carryForward: false, reason: "delta is unavailable (fail-closed)" };
  }
  // A PROVEN-complete empty delta (deltaComplete) means the main-relative
  // reduction found NO PR-own change since the prior reviewed head — an
  // integrate-only base-move that only replays already-merged main commits.
  // That carries forward: the zero-file loop below proves the surface untouched.
  // Without that proof an empty delta is indistinguishable from an unavailable
  // one, so it still fails closed.
  if (changedFiles.length === 0 && !deltaComplete) {
    return { carryForward: false, reason: "delta is empty or unavailable (fail-closed)" };
  }
  for (const file of changedFiles) {
    if (isDevLoopConfigSourcePath(file)) {
      return { carryForward: false, reason: `delta rewrites the dev-loop config source (reviewer pool/prompts): ${file}` };
    }
    const kind = classifyFile(file, rules);
    if (kind === "unknown" || kind === "asset") {
      return { carryForward: false, reason: `delta contains an ${kind === "asset" ? "asset" : "unclassifiable"} file (fail-closed): ${file}` };
    }
    if (surface.kinds.has(kind)) {
      return { carryForward: false, reason: `delta touches the angle's review surface (${kind}): ${file}` };
    }
  }
  return {
    carryForward: true,
    reason: `delta is provably outside the angle's review surface (surface kinds: ${[...surface.kinds].sort().join(", ")})`,
  };
}

/**
 * The file surface kinds the external Copilot code review actually reviews. Docs
 * and comment-only prose are NOT part of it; everything a Copilot review could
 * legitimately raise a code nit about is (code, tests, config, CI).
 * @type {Set<string>}
 */
const COPILOT_REVIEW_SURFACE_KINDS = new Set(["code", "test", "config", "ci"]);

/**
 * AC2, fail-closed: decide whether a post-convergence head bump may carry forward
 * a settled clean Copilot convergence instead of forcing a fresh BLOCKING Copilot
 * round. Carries forward ONLY when the delta since the converged head is provably
 * outside Copilot's review surface — a pure doc/prose-only bump (every changed
 * file classifies as `docs`; a code comment-only change classifies as `code` and
 * re-runs, since classifyFile is path-based). Any code/test/config/CI file, an unclassifiable
 * file, or an empty/unavailable delta -> re-run (fresh blocking round required).
 *
 * `deltaComplete` mirrors {@link resolveAngleCarryForward}: when the caller PROVES
 * `changedFiles` is the complete main-relative reduction, an EMPTY delta means an
 * integrate-only base-move touched no Copilot surface and the convergence carries
 * forward. Without the proof an empty delta still fails closed.
 *
 * @param {object} input
 * @param {string[]} input.changedFiles — delta since the converged head
 * @param {boolean} [input.deltaComplete=false] — proof the empty case is a real
 *   "nothing PR-own changed", not an unavailable delta
 * @param {import("../analysis/diff-analyzer.mts").ClassifyRules|null} [input.rules] — repository
 *   classification rules passed to classifyFile for each changed file.
 * @returns {{ carryForward: boolean, reason: string }}
 */
export function resolveConvergenceCarryForward({ changedFiles, deltaComplete = false, rules }: {
  changedFiles?: string[] | null;
  deltaComplete?: boolean;
  rules?: Parameters<typeof classifyFile>[1];
}): { carryForward: boolean; reason: string } {
  if (!Array.isArray(changedFiles)) {
    return { carryForward: false, reason: "delta is unavailable (fail-closed)" };
  }
  if (changedFiles.length === 0 && !deltaComplete) {
    return { carryForward: false, reason: "delta is empty or unavailable (fail-closed)" };
  }
  for (const file of changedFiles) {
    const kind = classifyFile(file, rules);
    if (kind === "unknown" || kind === "asset") {
      return { carryForward: false, reason: `delta contains an ${kind === "asset" ? "asset" : "unclassifiable"} file (fail-closed): ${file}` };
    }
    if (COPILOT_REVIEW_SURFACE_KINDS.has(kind)) {
      return { carryForward: false, reason: `delta touches Copilot's review surface (${kind}): ${file}` };
    }
  }
  return {
    carryForward: true,
    reason: changedFiles.length === 0
      ? "no PR-own change since the converged head (integrate-only base-move), provably outside Copilot's review surface"
      : "delta is a pure doc/prose bump, provably outside Copilot's review surface",
  };
}
