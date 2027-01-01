/**
 * Gate dispatch policy: light mode, risk paths, diff-class tier and fan-out units.
 */
import { isDeepStrictEqual } from "node:util";
import { classifyFile, isDevLoopConfigSourcePath, matchesGlob } from "../analysis/diff-analyzer.mts";
import { GATE_KEYS, isPlainObject, resolveClassifyRules, resolveGateConfig } from "../config/config.mts";
import { BUILTIN_PERSONAS } from "../config/role-routing.mts";
import type { ConfigInput, DevLoopConfig } from "../config/config.mts";
import { normalizeSeverity } from "./gate-fanin.mts";
import { LIFECYCLE_SETTINGS_KEYS } from "./gates.mts";
import { FANOUT_DEFAULTS } from "./reviewer-unit-bound.mts";
import { isClaudeHarness } from "./run-context.mjs";

/** The fields of the size budget outcome that the gate resolvers read. */
export interface SizeOutcomeFacts {
  outcome?: string;
  wholeLogicLoc?: number;
  tierLogicLoc?: { t1?: number };
  unclassifiedPaths?: string[];
}

export interface DispatchFacts {
  /** Repo-relative changed-file paths; absent fails safe to full_fanout. */
  changedFiles?: string[] | null;
  /** check-size-budget's outcome; absent or null fails safe to full_fanout. */
  sizeOutcome?: SizeOutcomeFacts | null;
  /** `gate:full` label present on the PR. */
  hasFullLabel?: boolean;
  /** Severities from the inline pass (escalation phase). */
  inlineFindingSeverities?: string[];
  /** Changed `package.json` paths proven version-only (see touchesRiskPath); absent means no exemption. */
  versionOnlyManifests?: string[];
  /**
   * A verified operator light-track grant binds this PR (GATE-EXEC-PROPORTIONALITY): step 3 is skipped, and the size
   * outcome must list zero `unclassifiedPaths` (a missing list is ambiguity); every other floor applies unchanged.
   * An inline result then carries the reason `operator_light_track`.
   */
  hasLightTrack?: boolean;
  /** The grant's target (`issue #<n>` or `PR #<n>`), returned as `source` on an `operator_light_track` result. */
  lightTrackSource?: string | null;
}

export interface DispatchMode {
  mode: "inline" | "full_fanout";
  reason: string;
  threshold: { maxFiles: number; maxLines: number; riskPaths: string[] } | null;
  source?: string | null;
}

/**
 * Resolve local implementation light mode: null when disabled (absent or
 * enabled=false), else { maxFiles, maxLines }.
 */
export function resolveLightMode(config: ConfigInput) {
  const cfg = config?.localImplementation?.lightMode;
  if (!cfg || cfg.enabled === false) return null;
  return {
    maxFiles: typeof cfg.maxFiles === "number" && Number.isFinite(cfg.maxFiles) && cfg.maxFiles > 0
      ? cfg.maxFiles
      : 3,
    maxLines: typeof cfg.maxLines === "number" && Number.isFinite(cfg.maxLines) && cfg.maxLines > 0
      ? cfg.maxLines
      : 200,
    // Repo-specific ADDITIONS to the risk-path floor (see touchesRiskPath) —
    // never the floor itself, which is hard-coded and always applied first.
    riskPaths: Array.isArray(cfg.riskPaths)
      ? cfg.riskPaths.filter((p: unknown) => typeof p === "string" && p.trim().length > 0)
      : [],
  };
}

/** Label that forces full fan-out regardless of change size. */
export const GATE_FULL_LABEL = "gate:full";

/**
 * Conservative, hard-coded risk-path denylist floor (GATE-EXEC-PROPORTIONALITY,
 * gate-review-sub-loop-contract.md): a diff touching any of these trees forces
 * full fan-out regardless of size. Hard-coded here — never sourced purely from
 * `.devloops`/extension-defaults layers — so a config layer that replaces its
 * own `localImplementation.lightMode` block (as this repo's own `.devloops`
 * already does for maxFiles/maxLines) can only ADD extra globs
 * (`lightMode.riskPaths`, unioned in by {@link touchesRiskPath}) and can never
 * drop this floor. Mirrors `DEFAULT_DIFF_EXCLUDE_GLOBS`'s "shipped default
 * always applied first, caller can only extend it" pattern
 * (review-dispatch-plan.mts). Every glob is deliberately OVER-inclusive per the
 * "ambiguity resolves toward MORE review" rule — a borderline path SHOULD trip
 * full fan-out, never quietly pass through:
 *  - gate/review: the dispatch-decision and fan-out/fan-in review-sub-loop
 *    machinery itself — a change here can move the very floor that decides
 *    review depth, so it always gets full review.
 *  - security/auth: any path naming auth/token/secret/credential, plus the
 *    dedicated security-tooling tree.
 *  - contract: normative contract docs and the ADR/test surfaces that back
 *    them.
 *  - hook: repo/CI hook wiring that runs on every commit or tool call.
 *  - release: publish/tag machinery, release CI workflows, and package
 *    publication metadata.
 * One narrowing: a `package.json` whose change is limited to `version` and the
 * first-party pins counts as no touch when the caller proves it through
 * {@link isVersionOnlyManifestChange} (see {@link touchesRiskPath}). Every other
 * glob above still applies to that file.
 * Glob subset (see {@link matchesGlob}): `**\/` matches
 * zero-or-more whole path segments, a lone `**` matches any suffix, a single
 * `*` matches within one path segment only.
 */
export const RISK_PATH_DENYLIST_DEFAULT = Object.freeze([
  // gate / review — the proportionality mechanism's own implementation, plus
  // any path named gate/review anywhere under scripts/ or packages/core/src/loop.
  // `x.m*s` names a source file under both extensions.
  "packages/core/src/config/config.m*s",
  "packages/core/src/config/role-routing.m*s",
  "packages/core/src/config/label-allowlist.m*s",
  "packages/core/src/config/ui-review-recipes.m*s",
  "packages/core/src/config/extension-defaults.yaml",
  "scripts/loop/check-size-budget.m*s",
  "packages/core/src/loop/size-budget.m*s",
  "scripts/loop/check-adr-tripwire.m*s",
  "scripts/loop/_adr-tripwire.m*s",
  "scripts/loop/resolve-gate-dispatch.m*s",
  "scripts/loop/detect-change-scope.m*s",
  "scripts/github/detect-checkpoint-evidence.m*s",
  "scripts/github/_devloops-source.m*s",
  "scripts/loop/_fetch-origin.m*s",
  "scripts/github/upsert-checkpoint-verdict.m*s",
  "scripts/github/_verdict-body.m*s",
  "scripts/github/_ready-checks.m*s",
  "scripts/github/emit-fanout-dispatch.m*s",
  "scripts/loop/consolidate-fanin.m*s",
  "scripts/lib/git-delta.m*s",
  "packages/core/src/loop/finding.m*s",
  "scripts/**/*gate*",
  "scripts/**/*review*",
  "packages/core/src/loop/*gate*",
  "packages/core/src/loop/*gate*/**",
  "packages/core/src/loop/*review*",
  "packages/core/src/loop/*review*/**",
  "skills/docs/gate-review-*",
  // security / auth
  "**/*auth*",
  "**/*token*",
  "**/*secret*",
  "**/*credential*",
  "scripts/security/**",
  // contract
  "skills/docs/*-contract.md",
  "test/contracts/**",
  "docs/decisions/**",
  // hook
  ".claude/hooks/**",
  ".githooks/**",
  "scripts/**/*hook*",
  // release
  "scripts/release/**",
  "scripts/**/*release*",
  "scripts/**/*publish*",
  ".github/workflows/*release*",
  ".github/workflows/*publish*",
  "package.json",
  "**/package.json",
]);

// The generated .claude mirror trees. scripts/claude/generate-claude-assets.mjs
// owns every file under them.
export const GENERATED_MIRROR_GLOBS = Object.freeze([
  ".claude/skills/**",
  ".claude/agents/**",
  ".claude/commands/**",
]);

// Paths the light-mode file/line count skips: changeset fragments and the
// generated .claude mirrors (proven byte-identical to their sources). Scope
// count only; the risk-path floor still sees every changed file.
export const SCOPE_COUNT_EXCLUDE_GLOBS = Object.freeze([
  "changes/*.md",
  ...GENERATED_MIRROR_GLOBS,
]);

export function isScopeCountExcluded(path: unknown) {
  // git emits "/" separators, so a literal backslash is a filename character, and
  // such a name is never excluded (fail closed).
  const p = String(path);
  return !p.includes("\\") && SCOPE_COUNT_EXCLUDE_GLOBS.some((pattern) => matchesGlob(p, pattern));
}

const MANIFEST_DENYLIST_GLOBS = Object.freeze(["package.json", "**/package.json"]);
const FIRST_PARTY_PINS = Object.freeze(["dev-loops", "@dev-loops/core"]);
const PIN_VERSION_RE = /^\^?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Pure predicate: do two `package.json` texts differ only in `version` and in
 * the `dependencies` ranges of the first-party packages (`dev-loops`,
 * `@dev-loops/core`)? Fails CLOSED (false) on unparseable or non-object text, on
 * any other differing key, on a first-party entry added or removed, on a
 * changed pin that is not `^?<semver>`, on a changed `version` that is not a
 * plain (caret-free) semver string, and on an unchanged non-primitive `version`.
 */
export function isVersionOnlyManifestChange(baseText: string, headText: string): boolean {
  let base;
  let head;
  try {
    base = JSON.parse(baseText);
    head = JSON.parse(headText);
  } catch {
    return false;
  }
  if (!isPlainObject(base) || !isPlainObject(head)) return false;
  // A changed version must be a plain semver string; parsed objects never compare `===`, so an unchanged object version is also refused.
  if (base.version !== head.version && !(typeof head.version === "string" && !head.version.startsWith("^") && PIN_VERSION_RE.test(head.version))) return false;
  const strip = (manifest: Record<string, any>) => {
    const clone = structuredClone(manifest);
    delete clone.version;
    if (isPlainObject(clone.dependencies)) for (const name of FIRST_PARTY_PINS) delete clone.dependencies[name];
    return clone;
  };
  if (!isDeepStrictEqual(strip(base), strip(head))) return false;
  return FIRST_PARTY_PINS.every((name) => {
    const before = isPlainObject(base.dependencies) ? base.dependencies[name] : undefined;
    const after = isPlainObject(head.dependencies) ? head.dependencies[name] : undefined;
    return before === after || (typeof before === "string" && typeof after === "string" && PIN_VERSION_RE.test(after));
  });
}

/**
 * Pure risk-path predicate: does ANY changed file match the shipped
 * {@link RISK_PATH_DENYLIST_DEFAULT} floor or a repo's additive
 * `localImplementation.lightMode.riskPaths` globs? Fails CLOSED (returns
 * `true`) when `changedFiles` is not a readable array — absence of evidence is
 * never triviality.
 * A file listed in `versionOnlyManifests` skips the two shipped `package.json`
 * globs only; every other shipped glob and every additive glob still applies.
 *
 * `changedFiles` are repo-relative paths, or anything non-array (ambiguous);
 * `extraDenylist` are additive globs from config, which never replace the floor;
 * `versionOnlyManifests` are the changed manifests proven version-only (absent
 * means no exemption).
 */
export function touchesRiskPath(changedFiles: unknown, extraDenylist: readonly string[] = [], versionOnlyManifests: readonly string[] = []): boolean {
  if (!Array.isArray(changedFiles)) return true;
  const extra = Array.isArray(extraDenylist) ? extraDenylist : [];
  const full = [...RISK_PATH_DENYLIST_DEFAULT, ...extra];
  const withoutManifest = [...RISK_PATH_DENYLIST_DEFAULT.filter((g) => !MANIFEST_DENYLIST_GLOBS.includes(g)), ...extra];
  const exempt = new Set(Array.isArray(versionOnlyManifests) ? versionOnlyManifests : []);
  return changedFiles.some((f) => {
    const name = String(f);
    return (exempt.has(name) ? withoutManifest : full).some((pattern) => matchesGlob(name, pattern));
  });
}

/**
 * Pure predicate: is a check-size-budget.mjs sizeOutcome genuinely T1-clean —
 * a `pass` outcome AND a finite, non-negative T1-tier slice equal to 0 (the
 * clean value)? `undefined > 0` and `NaN > 0` both evaluate false, so a bare
 * `!(t1 > 0)` comparison would read malformed/absent T1 evidence (a missing
 * `tierLogicLoc`, a non-numeric `t1`) as clean and admit the light path on
 * unreadable evidence. This requires a genuine NUMBER, never a truthiness
 * check, so malformed evidence fails CLOSED exactly like a real
 * size-budget computation error. The ONE shared predicate for this floor
 * (GATE-EXEC-PROPORTIONALITY): `resolveGateDispatchMode` below and the
 * size-budget merge gate (scripts/github/detect-checkpoint-evidence.mjs) both
 * call it, so they never drift onto two independently-maintained floor
 * implementations — mirroring how {@link touchesRiskPath} is the one shared
 * risk-path predicate.
 */
export function isSizeOutcomeT1Clean(sizeOutcome: SizeOutcomeFacts | null | undefined): boolean {
  if (sizeOutcome == null || typeof sizeOutcome !== "object") return false;
  if (sizeOutcome.outcome !== "pass") return false;
  const t1 = sizeOutcome.tierLogicLoc?.t1;
  return typeof t1 === "number" && Number.isFinite(t1) && t1 === 0;
}

/**
 * True when any changed file is a dev-loop config-source path. One shared
 * predicate: a diff that edits the config source could reclassify its own code.
 */
export function touchesConfigSource(changedFiles: readonly string[]): boolean {
  return changedFiles.some((f) => isDevLoopConfigSourcePath(f));
}

/**
 * The one light-mode over-cap decision, shared by gate dispatch and lightweight
 * startup eligibility: weighted logic LOC (`sizeOutcome.wholeLogicLoc`) above
 * `maxLines`, or the non-doc file count above `maxFiles`. An unreadable input
 * never counts as over; `locValid` tells the caller whether the LOC was usable.
 */
export function lightModeCapState(
  config: ConfigInput,
  threshold: { maxFiles: number; maxLines: number },
  { changedFiles, sizeOutcome }: { changedFiles?: string[] | null; sizeOutcome?: SizeOutcomeFacts | null } = {}
): { over: boolean; locValid: boolean } {
  const wholeLogicLoc = sizeOutcome?.wholeLogicLoc;
  const locValid = typeof wholeLogicLoc === "number" && Number.isFinite(wholeLogicLoc) && wholeLogicLoc >= 0;
  const over = (locValid && wholeLogicLoc > threshold.maxLines)
    || (Array.isArray(changedFiles) && countLightModeFiles(config, changedFiles) > threshold.maxFiles);
  return { over, locValid };
}

/**
 * Light-mode file count: changed files that are not scope-count excluded and do not
 * classify as docs. Code, test, config, CI, asset and unknown files all count. The one
 * shared counter for every light-mode caller (GATE-EXEC-PROPORTIONALITY).
 */
export function countLightModeFiles(config: ConfigInput, changedFiles: readonly string[]): number {
  const rules = resolveClassifyRules(config);
  return changedFiles.filter((f) => {
    if (isScopeCountExcluded(f)) return false;
    const kind = classifyFile(String(f), rules);
    return kind !== "docs";
  }).length;
}

/**
 * Decide whether a gate runs as a single-agent inline check or full fan-out,
 * from light-mode config + authoritative PR facts.
 *
 * Precedence (first match wins):
 *   1. `gate:full` label present              → full_fanout
 *   2. light mode disabled / no threshold      → full_fanout
 *   3. over threshold: weighted `sizeOutcome.wholeLogicLoc` > maxLines OR
 *      non-doc file count (countLightModeFiles) > maxFiles → full_fanout
 *      (skipped under `hasLightTrack`, which adds the unclassified-path floor after step 8)
 *   4. `changedFiles` unavailable (ambiguous)  → full_fanout
 *   5. a changed file touches a risk path      → full_fanout
 *      or is a dev-loop config source (`config_source_touch`: a PR can
 *      reclassify its own code as docs through `classify`, so it never goes inline)
 *   6. `sizeOutcome` or its `wholeLogicLoc` unavailable/invalid → full_fanout
 *   7. size-outcome escalate/block             → full_fanout
 *   8. size-outcome touches the T1 risk tier   → full_fanout
 *   9. inline finding severity in the gate's blockCleanOnFindingSeverities set
 *                                              → full_fanout (escalated)
 *   10. otherwise                              → inline
 *
 * Steps 4-8 are the GATE-EXEC-PROPORTIONALITY non-overridable floors
 * (gate-review-sub-loop-contract.md): they run only once the file/line
 * cap (step 3) has already passed. The line cap reads
 * `sizeOutcome.wholeLogicLoc`, so callers supply `sizeOutcome` (and
 * `changedFiles`) whenever light mode is on. A caller that omits them for
 * an otherwise-under-cap diff fails CLOSED (full fan-out) rather than silently
 * treating missing evidence as trivial — no flag/waiver/prompt can lower these
 * floors.
 *
 * Pre-check omits `inlineFindingSeverities` (decides whether to run the inline
 * pass at all); escalation passes the inline pass's severities. Absent/partial
 * `facts.sizeOutcome`/`facts.changedFiles` fails safe to full_fanout.
 */
export function resolveGateDispatchMode(
  config: ConfigInput,
  gate: string,
  { changedFiles, sizeOutcome, hasFullLabel = false, inlineFindingSeverities, versionOnlyManifests, hasLightTrack = false, lightTrackSource = null }: DispatchFacts = {}
): DispatchMode {
  if (hasFullLabel) {
    return { mode: "full_fanout", reason: "gate_full_label", threshold: null };
  }
  const threshold = resolveLightMode(config);
  if (!threshold) {
    return { mode: "full_fanout", reason: "light_mode_disabled", threshold: null };
  }
  const { over, locValid } = lightModeCapState(config, threshold, { changedFiles, sizeOutcome });
  // A verified light-track grant lifts only this check; every floor below still applies.
  if (over && !hasLightTrack) {
    return { mode: "full_fanout", reason: "over_threshold", threshold };
  }
  if (!Array.isArray(changedFiles)) {
    return { mode: "full_fanout", reason: "changed_files_unavailable", threshold };
  }
  if (touchesRiskPath(changedFiles, threshold.riskPaths, versionOnlyManifests)) {
    return { mode: "full_fanout", reason: "risk_path_touch", threshold };
  }
  // The file count reads the checkout `classify` rules at dispatch and post time and the base's in the merge check with
  // `--base-ref-name` (a PR's weighted LOC reads the base's; lightweight startup reads both from the checkout), so a
  // diff editing the config source could pass code as docs. Fail closed.
  if (touchesConfigSource(changedFiles)) {
    return { mode: "full_fanout", reason: "config_source_touch", threshold };
  }
  if (sizeOutcome == null || typeof sizeOutcome !== "object" || !locValid) {
    return { mode: "full_fanout", reason: "size_outcome_unavailable", threshold };
  }
  if (sizeOutcome.outcome !== "pass") {
    const outcomeLabel = typeof sizeOutcome.outcome === "string" && sizeOutcome.outcome.length > 0 ? sizeOutcome.outcome : "unknown";
    return { mode: "full_fanout", reason: `size_outcome_${outcomeLabel}`, threshold };
  }
  // GATE-EXEC-PROPORTIONALITY: delegate the pass+T1-clean decision to the one
  // shared predicate (isSizeOutcomeT1Clean, above) so this resolver and the
  // size-budget merge gate never drift onto two independently-maintained
  // floor implementations. A malformed/partial T1 value (missing, NaN,
  // negative, non-numeric) is ambiguity, not triviality, so it fails CLOSED to
  // `size_outcome_unavailable` exactly like a missing sizeOutcome altogether —
  // never a naive `t1 > 0` truthiness read.
  if (!isSizeOutcomeT1Clean(sizeOutcome)) {
    const t1 = sizeOutcome.tierLogicLoc?.t1;
    const reason = typeof t1 === "number" && Number.isFinite(t1) && t1 > 0 ? "size_outcome_t1" : "size_outcome_unavailable";
    return { mode: "full_fanout", reason, threshold };
  }
  // The grant replaces the size cap, so the lifted case also needs a size outcome that names its unclassified paths: a missing list is ambiguity.
  if (hasLightTrack) {
    if (!Array.isArray(sizeOutcome.unclassifiedPaths)) return { mode: "full_fanout", reason: "size_outcome_unavailable", threshold };
    if (sizeOutcome.unclassifiedPaths.length > 0) return { mode: "full_fanout", reason: "size_outcome_unclassified_path", threshold };
  }
  if (Array.isArray(inlineFindingSeverities) && inlineFindingSeverities.length > 0) {
    // Both sides normalize legacy spellings so a "defer" finding still
    // compares against a "low" blocking entry and vice versa.
    const blocking = new Set(resolveGateConfig(config, gate).blockCleanOnFindingSeverities.map((s) => normalizeSeverity(s)));
    if (inlineFindingSeverities.some((s) => blocking.has(normalizeSeverity(s)))) {
      return { mode: "full_fanout", reason: "escalated", threshold };
    }
  }
  return hasLightTrack
    ? { mode: "inline", reason: "operator_light_track", threshold, source: lightTrackSource }
    : { mode: "inline", reason: "under_threshold", threshold };
}

/** Default auto-chunk size for ungrouped angles (`gates.fanout.maxAnglesPerGroup`). */
export const DEFAULT_MAX_ANGLES_PER_GROUP = FANOUT_DEFAULTS.maxAnglesPerGroup;

/**
 * Default concurrent-dispatch-unit cap per wave (`gates.fanout.maxConcurrent`), consumed by
 * `scheduleFanoutWaves` (@dev-loops/core/loop/gate-fanin).
 */
export const DEFAULT_FANOUT_MAX_CONCURRENT = FANOUT_DEFAULTS.maxConcurrent;

/**
 * Resolve `gates.fanout.sequential` (default false). Serial one-at-a-time
 * dispatch of heavy reviewers so each writes its evidence before the next
 * starts. Separate from `maxConcurrent`. The shipped default stays false for
 * cross-harness non-regression.
 */
export function resolveFanoutSequential(config: ConfigInput): boolean {
  const s = config?.gates?.fanout?.sequential;
  return s === true;
}

/**
 * Claude-harness-scoped cap on effective fan-out concurrency (per ADR
 * docs/decisions/0069-claude-harness-fanout-concurrency-clamp.md, amended by
 * docs/decisions/0083-raise-claude-fanout-concurrency-cap-to-4.md and
 * docs/decisions/0095-single-wave-gate-fanout.md). The
 * `GATE-EXEC-DISPATCH-RETRY-BACKOFF` retry/backoff policy turns a single 429
 * into latency instead of a failed drive, so this cap only bounds the
 * steady-state per-wave burst (driver + dispatch units) for a single-driver
 * Claude session; other harnesses (pi, unknown) are unaffected — see
 * `resolveFanoutEffectiveConcurrency`. At 5 it matches the shipped
 * maxConcurrent default, so a full shipped round packs into one wave.
 */
export const CLAUDE_MAX_EFFECTIVE_CONCURRENT = 5;

/**
 * Resolve the effective fan-out concurrency (dispatch units per wave): 1 when
 * `gates.fanout.sequential` is set, else `resolveFanoutMaxConcurrent`. Under the
 * Claude harness (`isClaudeHarness(env)`) that value is additionally
 * clamped to `CLAUDE_MAX_EFFECTIVE_CONCURRENT` so a single-driver Claude
 * session's per-wave burst (driver + dispatch units) stays within its rate
 * limit without lowering the shipped cross-harness default (schema/config
 * surface unchanged) or requiring an operator-imposed throttle. Every other
 * harness (pi, unknown, no env) returns the configured value unchanged.
 */
export function resolveFanoutEffectiveConcurrency(config: ConfigInput, env: Record<string, string | undefined> = process.env): number {
  const base = resolveFanoutSequential(config) ? 1 : resolveFanoutMaxConcurrent(config);
  return isClaudeHarness(env) ? Math.min(base, CLAUDE_MAX_EFFECTIVE_CONCURRENT) : base;
}

/**
 * Resolve `gates.fanout.maxAnglesPerGroup` (default 5, min 1). Defensive,
 * independent of zod: a non-integer or sub-1 value falls back to the default so
 * a malformed raw merged config (which loadDevLoopConfig still returns) never
 * crashes Phase 2.
 */
export function resolveMaxAnglesPerGroup(config: ConfigInput): number {
  const n = config?.gates?.fanout?.maxAnglesPerGroup;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) return DEFAULT_MAX_ANGLES_PER_GROUP;
  return n;
}

/**
 * Pure eligibility helper for `gates.fanout.sizeTiers` (ADR 0278): does this
 * round use a size tier? Checks run in precedence order and the first failure
 * names the reason, which keeps existing grouping: an empty or absent list,
 * per-angle mode, a gate other than draft/preApproval, `gate:full` label, size
 * evidence that is missing, unreadable changed files, a wLoC above the last
 * tier, then the selected tier's optional `maxFiles`. A round that passes all
 * of them uses the first tier at or above its wLoC, whatever its risk-path,
 * config-source, size-outcome, T1 or light-mode escalation facts.
 */
export function resolveFanoutSizeTier(config: ConfigInput, gate: string, { sizeOutcome, changedFiles, hasFullLabel = false }: DispatchFacts = {}) {
  const fanout = config?.gates?.fanout;
  const tiers = fanout?.sizeTiers;
  const none = (reason: string) => ({ tier: null, reason });
  if (!Array.isArray(tiers) || tiers.length === 0) return none("size_tiers_unconfigured");
  if (fanout!.mode === "per-angle") return none("per_angle_mode"); // `!`: a tier list exists only inside `fanout`
  if (!LIFECYCLE_SETTINGS_KEYS.some((key) => key === gate)) return none("gate_not_tiered");
  if (hasFullLabel) return none("gate_full_label");
  const loc = sizeOutcome?.wholeLogicLoc;
  if (sizeOutcome == null || typeof sizeOutcome !== "object" || typeof loc !== "number" || !Number.isFinite(loc) || loc < 0) return none("size_outcome_unavailable");
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return none("changed_files_unavailable");
  const tier = tiers.find((t) => loc <= t.maxWholeLogicLoc);
  if (!tier) return none("above_size_tiers");
  if (typeof tier.maxFiles === "number" && countLightModeFiles(config, changedFiles) > tier.maxFiles) return none("over_tier_max_files");
  return { tier, reason: "size_tier_applied" };
}

/**
 * Resolve `gates.fanout.maxConcurrent` (default 5, min 1). The
 * max dispatch units (groups) the conductor dispatches concurrently per wave.
 * Defensive, independent of zod (same rationale as resolveMaxAnglesPerGroup).
 */
export function resolveFanoutMaxConcurrent(config: ConfigInput): number {
  const m = config?.gates?.fanout?.maxConcurrent;
  if (typeof m !== "number" || !Number.isInteger(m) || m < 1) return DEFAULT_FANOUT_MAX_CONCURRENT;
  return m;
}

/**
 * Resolve grouped fan-out dispatch: map a round's resolved angles onto the
 * dispatch units it dispatches.
 *
 * Precedence (first match wins):
 *   1. `gates.fanout.mode === "per-angle"` → bypasses configured groups; one
 *      singleton unit per angle (NOT equivalent to maxAnglesPerGroup: 1 when
 *      configured groups match)
 *   2. default `grouped` → configured `gates.fanout.groups` match first, then
 *      leftover ungrouped angles auto-chunk into units of ≤ `maxAnglesPerGroup`
 *
 * `gate:full` (`options.fullLabel`) does NOT restore per-angle dispatch: it
 * forces the full angle set upstream (resolveGateTier) and dispatches GROUPED
 * here (ADR 0048); `fullLabel` is a no-op, accepted for API stability.
 * Configured groups are NEVER split by `maxAnglesPerGroup` (only the leftover
 * pool is chunked). An unmatched group is dropped, never emitted empty.
 *
 * Defensive, independent of zod: a malformed `gates.fanout.groups` entry (from
 * a raw merged config that failed validation on any layer) is dropped (its
 * angles fall to the leftover pool), never thrown — this resolver degrades to a
 * smaller grouping table rather than crash Phase 2. `resolvedAngles` is
 * deduplicated up front so a duplicate never mints two units sharing one name.
 *
 * `gate` is unused today (fan-out grouping is a global policy, accepted for
 * symmetry with the other resolvers); `resolvedAngles` are this round's angle names.
 */
export function resolveFanoutGroups(config: ConfigInput, gate: string, resolvedAngles: readonly string[] | null | undefined, { fullLabel = false } = {}): { name: string; angles: string[] }[] {
  const angles: string[] = Array.isArray(resolvedAngles)
    ? [...new Set<string>(resolvedAngles.filter((a: unknown) => typeof a === "string" && a.trim().length > 0).map((a: string) => a.trim()))]
    : [];
  const perAngleGroups = () => angles.map((name) => ({ name, angles: [name] }));
  // per-angle: bypass configured groups, one singleton unit per angle. gate:full
  // does not take this branch (ADR 0048): fullLabel is a no-op here.
  const fanout: NonNullable<NonNullable<DevLoopConfig["gates"]>["fanout"]> | Record<string, never> = config?.gates?.fanout ?? {};
  if (fanout.mode === "per-angle") return perAngleGroups();
  const angleSet = new Set(angles);
  const rawGroups = Array.isArray(fanout.groups) ? fanout.groups : [];
  const configuredGroups: { name: string; angles: string[] }[] = [];
  const seenGroupNames = new Set<string>();
  for (const group of rawGroups) {
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    const name = typeof group.name === "string" ? group.name.trim() : "";
    if (name.length === 0 || seenGroupNames.has(name)) continue;
    const groupAngles = Array.isArray(group.angles)
      ? [...new Set<string>(group.angles.filter((a: unknown) => typeof a === "string" && a.trim().length > 0).map((a: string) => a.trim()))]
      : [];
    if (groupAngles.length === 0) continue;
    seenGroupNames.add(name);
    configuredGroups.push({ name, angles: groupAngles });
  }
  const grouped = new Set<string>();
  const result: { name: string; angles: string[] }[] = [];
  for (const group of configuredGroups) {
    const members = group.angles.filter((a) => angleSet.has(a) && !grouped.has(a));
    if (members.length === 0) continue;
    for (const a of members) grouped.add(a);
    result.push({ name: group.name, angles: members });
  }
  // Leftover ungrouped angles auto-chunk into units of ≤ maxAnglesPerGroup;
  // configured groups (matched above) are never split by this knob.
  // Deterministic input order + stable unit names.
  const usedNames = new Set(result.map((g) => g.name));
  const leftover = angles.filter((name) => !grouped.has(name));
  const maxAnglesPerGroup = resolveMaxAnglesPerGroup(config);
  for (let i = 0; i < leftover.length; i += maxAnglesPerGroup) {
    const chunk = leftover.slice(i, i + maxAnglesPerGroup);
    const unitName = stableAutoChunkUnitName(chunk, usedNames);
    usedNames.add(unitName);
    result.push({ name: unitName, angles: chunk });
  }
  return result;
}

/**
 * Deterministic, stable dispatch-unit name for an auto-chunked leftover unit.
 * A single-angle chunk uses the angle name (disambiguated to `angle:<name>` on
 * collision); a multi-angle chunk is `group:<a>+<b>+<c>` from its ordered
 * members (with a `#N` suffix on collision). Names key reviewer-sentinel scopes
 * and provenance, so they must be unique. Pure.
 *
 * `chunk` is non-empty and deterministically ordered; `usedNames` holds the
 * already-emitted unit names (mutated by the caller).
 */
function stableAutoChunkUnitName(chunk: string[], usedNames: Set<string>): string {
  if (chunk.length === 1) {
    const name = chunk[0];
    return usedNames.has(name) ? `angle:${name}` : name;
  }
  const base = `group:${chunk.join("+")}`;
  if (!usedNames.has(base)) return base;
  let k = 2;
  while (usedNames.has(`${base}#${k}`)) k++;
  return `${base}#${k}`;
}

/**
 * Resolve review angles for a gate: `mandatoryAngles ∪ angles − disabled`,
 * deduplicated. Returns null when the gate has no configured `angles` at all
 * (caller falls back to skill defaults); an explicitly-empty `angles: []`
 * returns `[]`.
 */
export function resolveGateAngles(config: ConfigInput, gate: string): string[] | null {
  const gateConfig = resolveGateConfig(config, gate);
  if (gateConfig.angles === null && gateConfig.mandatoryAngles.length === 0) return null;
  // gateConfig.angles is already exclude-filtered; the excludeAngles filter
  // below is a defensive no-op for hand-built config objects that set
  // excludeAngles/angles independently.
  const excluded = new Set(gateConfig.excludeAngles);
  const merged = [...new Set([...gateConfig.mandatoryAngles, ...(gateConfig.angles ?? [])])];
  return merged.filter(a => !excluded.has(a));
}

/**
 * Resolve the global lens catalog for additive angle selection: the explicit
 * `gates.anglePool` override when configured, else the union of the persona
 * registry's angle names and every angle configured across this config's own
 * gates. The persona registry alone omits pool angles with no dedicated
 * persona (e.g. ci-guard, link-check).
 */
export function resolveAnglePool(config: ConfigInput): string[] {
  const explicit = config?.gates?.anglePool;
  if (Array.isArray(explicit) && explicit.length > 0) {
    return [...new Set(explicit.map(a => (typeof a === "string" ? a.trim() : "")).filter(a => a.length > 0))];
  }
  const configured = GATE_KEYS.flatMap((gate) => {
    const gateConfig = resolveGateConfig(config, gate);
    return [...(gateConfig.angles ?? []), ...gateConfig.mandatoryAngles];
  });
  return [...new Set([...BUILTIN_PERSONAS, ...configured])];
}

/**
 * Resolve a gate's ANGLE ENFORCEMENT CONTRACT: the mandatory angles a
 * fanout_fanin verdict must cover and the pool its recorded angles must stay
 * within. Single source of truth for every angle-coverage consumer.
 *
 * `mandatoryAngles` is filtered through `excludeAngles` so excluding a
 * mandatory angle cannot deadlock every fanout write (missing-mandatory if
 * omitted, foreign if recorded). `pool` is resolveGateAngles, widened to the
 * global catalog (resolveAnglePool) when `additiveAngles` is on, with
 * excludeAngles still a hard ceiling (except the SECURITY_SENSITIVE_SEAM
 * `threat-model` exception, which is always added to the `pool` of the draft
 * and preApproval gates, whether or not they list or exclude it);
 * a null pool skips the foreign check.
 */
export function resolveGateAngleContract(config: ConfigInput, gate: string): { mandatoryAngles: string[]; pool: string[] | null } {
  const gateConfig = resolveGateConfig(config, gate);
  const mandatoryAngles = gateConfig.mandatoryAngles.filter((a) => !gateConfig.excludeAngles.includes(a));
  let pool = resolveGateContractBasePool(config, gate);
  // The security-seam override may record threat-model even when the gate does
  // not pool it, so it is never a foreign angle.
  if (pool !== null && SEAM_GATES.has(gate) && !pool.includes(SECURITY_SEAM_ANGLE)) pool = [...pool, SECURITY_SEAM_ANGLE];
  return { mandatoryAngles, pool };
}

// The contract pool before the seam widening: the static angle set, widened to
// the global catalog under additiveAngles, with excludeAngles a hard ceiling.
function resolveGateContractBasePool(config: ConfigInput, gate: string) {
  const gateConfig = resolveGateConfig(config, gate);
  const pool = resolveGateAngles(config, gate);
  if (!gateConfig.additiveAngles || pool === null) return pool;
  return [...new Set([...pool, ...resolveAnglePool(config)])].filter((a) => !gateConfig.excludeAngles.includes(a));
}

/** Angle the gate-review contract never drops on a SECURITY_SENSITIVE_SEAM diff. */
export const SECURITY_SEAM_ANGLE = "threat-model";
/** Gate keys whose rounds the seam override applies to. */
export const SEAM_GATES = new Set<string>(LIFECYCLE_SETTINGS_KEYS);

/**
 * Resolve the diff-class angle tier for a gate from its ordered
 * `gates.<gate>.tiers` (first-match-wins). Pure; the single source of truth for
 * tier selection, consulted at the top of resolveGateAnglesDynamic before any
 * dynamic reduction.
 *
 * FAIL CLOSED at every uncertain step: `gate:full`, no tiers, an
 * unavailable/malformed scope, a changed dev-loop config-source file, or an
 * unclassifiable file all resolve to `tier: null`. A matched tier's angle set
 * is validated against the gate's pool — ANY tier angle outside a non-null pool
 * voids the WHOLE match (a typo'd tier angle is caught here, not by silently
 * dropping reviewers at gate time).
 *
 * @param [facts.changedFiles] — repo-relative changed file paths for this diff
 * @param [facts.filesChanged] — count of changed files
 * @param [facts.linesChanged] — count of changed lines (added + deleted)
 * @param [facts.hasFullLabel] — `gate:full` label present on the PR
 */
export function resolveGateTier(config: ConfigInput, gate: string, { changedFiles, filesChanged, linesChanged, hasFullLabel = false }: {
  changedFiles?: string[] | null;
  filesChanged?: number;
  linesChanged?: number;
  hasFullLabel?: boolean;
} = {}): { tier: string | null; angles: string[] | null; reason: string } {
  if (hasFullLabel) {
    return { tier: null, angles: null, reason: "gate_full_label" };
  }
  const tiers = resolveGateConfig(config, gate).tiers;
  if (tiers.length === 0) {
    return { tier: null, angles: null, reason: "no_tiers_configured" };
  }
  if (
    !Array.isArray(changedFiles) || changedFiles.length === 0 ||
    !Number.isFinite(filesChanged) || !Number.isFinite(linesChanged)
  ) {
    return { tier: null, angles: null, reason: "scope_unavailable" };
  }
  if (touchesConfigSource(changedFiles)) {
    return { tier: null, angles: null, reason: "config_source_delta" };
  }
  const rules = resolveClassifyRules(config);
  const kinds = changedFiles.map((f) => classifyFile(f, rules));
  if (kinds.some((k) => k === "unknown")) {
    return { tier: null, angles: null, reason: "unclassifiable_file" };
  }
  // Read from the raw block so a disabled light mode still keeps its riskPaths.
  const rawRiskPaths = config?.localImplementation?.lightMode?.riskPaths;
  const riskPaths = Array.isArray(rawRiskPaths)
    ? rawRiskPaths.filter((p: unknown) => typeof p === "string" && p.trim().length > 0)
    : [];
  // Fail closed like isScopeCountExcluded: git emits "/" separators, so a backslash,
  // a leading "/" or a "."/".." segment is never inside a disposable glob.
  const insidePathGlobs = (file: unknown, globs: string[]) => {
    const p = String(file);
    if (p.includes("\\") || p.startsWith("/") || p.split("/").some((s) => s === "." || s === "..")) return false;
    return globs.some((g) => matchesGlob(p, g));
  };
  const matched = tiers.find((t) => {
    const match: NonNullable<typeof t.match> | Record<string, never> = t.match ?? {};
    // cast: `includes` only compares
    if (Array.isArray(match.kinds) && !kinds.every((k) => (match.kinds as string[]).includes(k))) return false;
    if (Array.isArray(match.paths)) {
      // `!` here and below: the scope check above refused a missing list or count
      if (!changedFiles.every((f) => insidePathGlobs(f, match.paths!))) return false;
      if (touchesRiskPath(changedFiles, riskPaths)) return false;
    }
    if (typeof match.maxFiles === "number" && filesChanged! > match.maxFiles) return false;
    if (typeof match.maxLines === "number" && linesChanged! > match.maxLines) return false;
    return true;
  });
  if (!matched) {
    return { tier: null, angles: null, reason: "no_tier_match" };
  }
  const { mandatoryAngles } = resolveGateAngleContract(config, gate);
  // Checked against the pool before the seam widening, so a tier cannot run
  // threat-model on a gate that does not configure it.
  const pool = resolveGateContractBasePool(config, gate);
  if (pool !== null && matched.angles.some((a) => !pool.includes(a))) {
    return { tier: null, angles: null, reason: "angle_outside_pool" };
  }
  return { tier: matched.name, angles: [...new Set([...mandatoryAngles, ...matched.angles])], reason: "tier_match" };
}

/**
 * The gate-coordinator-owned deterministic review-proportionality plan
 * (GATE-EXEC-PROPORTIONALITY, gate-coordinator-fanout-contract.md): execution
 * mode, reason and floors. It selects no angles and no grouping; the gate
 * context holds those. Delegates to {@link resolveGateDispatchMode} (mode,
 * including the non-overridable size-cap/risk-path/size-outcome/ambiguity
 * floors) and {@link resolveGateTier} (diff classification only). No git I/O.
 *
 * Floor precedence: every fired floor affects DISPATCH only. A RISK-signal
 * floor — the risk-path denylist (`risk_path_touch`), a non-clean/ambiguous
 * size-budget outcome (`size_outcome_*`, `size_outcome_unavailable`), missing
 * changed-file evidence (`changed_files_unavailable`), or an unclassifiable
 * diff (`resolveGateTier`'s `unclassifiable_file`) — ALWAYS forces
 * `full_fanout`, as does the hard size cap (`over_threshold`). A `gate:full`
 * label and disabled light mode continue to govern dispatch mode
 * independently; `light_mode_disabled` is not a floor.
 *
 * `scope` serves only to detect an unclassifiable file, which needs finite
 * counts. The light-mode cap reads `sizeOutcome.wholeLogicLoc` and `changedFiles`.
 * `versionOnlyManifests` reaches the dispatch floor only. The other facts are
 * those of {@link resolveGateDispatchMode}.
 */
export function resolveReviewProportionality(config: ConfigInput, gate: string, {
  scope,
  changedFiles,
  sizeOutcome,
  hasFullLabel = false,
  inlineFindingSeverities,
  versionOnlyManifests,
  hasLightTrack = false,
  lightTrackSource = null,
}: DispatchFacts & { scope?: { filesChanged?: number; linesChanged?: number } } = {}) {
  const dispatch = resolveGateDispatchMode(config, gate, { changedFiles, sizeOutcome, hasFullLabel, inlineFindingSeverities, versionOnlyManifests, hasLightTrack, lightTrackSource });
  const tier = resolveGateTier(config, gate, {
    changedFiles,
    filesChanged: scope?.filesChanged,
    linesChanged: scope?.linesChanged,
    hasFullLabel,
  });
  const floors = Object.freeze({
    sizeCap: dispatch.reason === "over_threshold",
    riskPath: dispatch.reason === "risk_path_touch" || dispatch.reason === "config_source_touch",
    sizeOutcome: typeof dispatch.reason === "string" && dispatch.reason.startsWith("size_outcome_") && dispatch.reason !== "size_outcome_unavailable",
    ambiguity: dispatch.reason === "changed_files_unavailable" || dispatch.reason === "size_outcome_unavailable",
    // resolveGateDispatchMode has no diff-classification awareness of its own
    // (only resolveGateTier classifies files); an unclassifiable diff is
    // ambiguity too and must not silently reach inline just because the
    // dispatch-mode facts alone looked trivial.
    unclassifiable: tier.reason === "unclassifiable_file",
  });
  // sizeCap (over_threshold) is deliberately EXCLUDED from the risk-signal
  // floor set: it predates the risk/ambiguity floors. Every floor affects the
  // dispatch mode only.
  const dispatchFloorFired = floors.riskPath || floors.sizeOutcome || floors.ambiguity;
  const floored = dispatchFloorFired || floors.unclassifiable;
  const mode = floored ? "full_fanout" : dispatch.mode;
  const reason = floored && !dispatchFloorFired ? "unclassifiable_diff" : dispatch.reason;
  return Object.freeze({
    mode,
    reason,
    floors,
    ...(dispatch.source ? { source: dispatch.source } : {}),
  });
}
