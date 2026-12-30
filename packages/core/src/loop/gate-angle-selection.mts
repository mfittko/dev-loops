/**
 * The choice of a gate's review angles from a diff.
 */
import { analyzeDiff, analyzeT0, analyzeT1, classifyFile, decodeGitDiffPathToken } from "../analysis/diff-analyzer.mts";
import type { ClassifyRules } from "../analysis/diff-analyzer.mts";
import { resolveDynamicAngles } from "../analysis/change-classifier.mts";
import { resolveClassifyRules, resolveGateConfig } from "../config/config.mts";
import type { ConfigInput } from "../config/config.mts";
import { SEAM_GATES, SECURITY_SEAM_ANGLE, resolveAnglePool, resolveGateAngles, resolveGateTier, resolveReviewProportionality } from "./gate-dispatch-policy.mts";
import type { SizeOutcomeFacts } from "./gate-dispatch-policy.mts";

interface DynamicOptions {
  diff?: { nameStatusOutput: string; diffOutput?: string } | null;
  /** `gate:full` label present on the PR (bypasses tier resolution). */
  hasFullLabel?: boolean;
  /** Opt into the GATE-EXEC-PROPORTIONALITY floor check. */
  checkFloors?: boolean;
  /** Read only when `checkFloors` is true. */
  sizeOutcome?: SizeOutcomeFacts | null;
  /**
   * True in a draft_gate round, or in a pre_approval_gate round at a head where no draft_gate round ran threat-model
   * (caller-derived; defaults to true only for `draft`); only then does a SECURITY_SENSITIVE_SEAM diff force
   * threat-model past `enabled: false`, so a pre_approval_gate round after a draft round at the same head does not
   * re-run it.
   */
  seamFirstRound?: boolean;
  /**
   * Caller-supplied verbatim override (e.g. CLI `--angles`); wins over tier/dynamic resolution but NEVER over a fired
   * floor (a fired floor refuses the override and continues to tier/dynamic best-effort selection); a
   * SECURITY_SENSITIVE_SEAM diff still adds threat-model to the explicit set (when seamFirstRound).
   */
  explicitAngles?: string[] | null;
}

export interface AngleSelection {
  recommendedAngles: string[] | null;
  skippedAngles: string[];
  reasons: Record<string, string>;
  dynamicAnglesActive: boolean;
  addedAngles: string[];
  addedReasons: Record<string, string>;
}

/**
 * Resolve gate angles dynamically when `dynamicAngles` is enabled.
 *
 * Diff analysis (../analysis/*) filters the configured angle list to angles
 * relevant to the change set. When `dynamic.subtractive: false`, returns the
 * full configured list. Without a diff, it returns that static pool. When
 * `additiveAngles` is on, catalog angles from resolveAnglePool may also be added, with
 * `excludeAngles` a hard ceiling.
 *
 * Diff-class tiers (resolveGateTier) are consulted FIRST: a tier match returns
 * that tier's angle set (unioned with mandatory) directly and skips the
 * subtractive/additive machinery.
 *
 * GATE-EXEC-PROPORTIONALITY floor-awareness (opt-in via `checkFloors`): when
 * the caller supplies `checkFloors: true` (and, when available, `sizeOutcome`
 * from check-size-budget.mjs), this delegates floor determination to {@link
 * resolveReviewProportionality} — the SAME composer resolve-gate-dispatch.mjs
 * uses — over the SAME diff-derived changed-file/scope facts. A fired floor
 * forces `full_fanout` DISPATCH and refuses an explicit override, but with a
 * diff the angle SET is always the tier-or-dynamic best-effort selection below;
 * uncertainty never widens it to the full untriered pool. Omitted (default), this resolves
 * exactly as before — a caller that does not have size-budget evidence to hand
 * is unaffected.
 */
export async function resolveGateAnglesDynamic(config: ConfigInput, gate: string, options: DynamicOptions = {}): Promise<AngleSelection> {
  const result = selectGateAnglesDynamic(config, gate, options);
  if (!Array.isArray(result.recommendedAngles)) return result;
  // Config-disabled angles never reach the pool, so record each as a dropped
  // entry; no angle drop is silent.
  const missing = resolveGateConfig(config, gate).excludeAngles
    // `!`: the `isArray` check above holds; a callback loses the narrowing
    .filter((a) => !result.recommendedAngles!.includes(a) && !result.skippedAngles.includes(a));
  if (missing.length === 0) return result;
  return {
    ...result,
    skippedAngles: [...result.skippedAngles, ...missing],
    reasons: { ...result.reasons, ...Object.fromEntries(missing.map((a) => [a, "config_disabled"])) },
  };
}

// Security-seam override shared by the explicit, tier and static paths: on a
// seam diff, threat-model is added past `enabled: false` and recorded as an
// added angle so the override is never silent.
function applySeamOverride(config: ConfigInput, gate: string, diff: DynamicOptions["diff"], result: AngleSelection, seamFirstRound: boolean): AngleSelection {
  // cast: each caller passes a list, not the `null` of a gate without angles
  const { recommendedAngles, skippedAngles, reasons } = result as AngleSelection & { recommendedAngles: string[] };
  if (!diff || !seamFirstRound || !SEAM_GATES.has(gate) || recommendedAngles.includes(SECURITY_SEAM_ANGLE)) return result;
  const seamCategories = analyzeDiff({
    nameStatusOutput: diff.nameStatusOutput,
    diffOutput: diff.diffOutput,
    rules: resolveClassifyRules(config),
  }).t1?.changeCategories ?? [];
  if (!seamCategories.includes("SECURITY_SENSITIVE_SEAM")) return result;
  const { [SECURITY_SEAM_ANGLE]: _dropped, ...otherReasons } = reasons;
  return {
    ...result,
    recommendedAngles: [...recommendedAngles, SECURITY_SEAM_ANGLE],
    skippedAngles: skippedAngles.filter((a) => a !== SECURITY_SEAM_ANGLE),
    reasons: otherReasons,
    addedAngles: [SECURITY_SEAM_ANGLE],
    addedReasons: { [SECURITY_SEAM_ANGLE]: "SECURITY_SENSITIVE_SEAM" },
  };
}

function selectGateAnglesDynamic(config: ConfigInput, gate: string, { diff, hasFullLabel = false, checkFloors = false, sizeOutcome, explicitAngles, seamFirstRound = gate === "draft" }: DynamicOptions = {}): AngleSelection {
  // Tier scope facts: changedFiles/filesChanged from T0, linesChanged from T1's
  // real added+deleted count (analyzeDiff's inferred-category path reports a
  // fake 0 for an unambiguous docs-only diff — see analyzeT1/analyzeDiff).
  let changedFiles;
  let filesChanged;
  let linesChanged;
  let prosePresent = false;
  let rules: ClassifyRules | null | undefined;
  if (diff) {
    rules = resolveClassifyRules(config);
    const t0 = analyzeT0(diff.nameStatusOutput, rules);
    // AC5: a rename row feeds BOTH endpoints, matching the `--no-renames` readers
    // in resolve-gate-dispatch and detect-change-scope (analyzeT0 keeps only the destination).
    const renameSources = diff.nameStatusOutput.split("\n")
      .map((line: string) => line.split("\t"))
      .filter((parts: string[]) => parts.length >= 3 && parts[0].startsWith("R"))
      .map((parts: string[]) => decodeGitDiffPathToken(parts[1]))
      .filter((p: string) => p && !t0.files.includes(p));
    changedFiles = [...t0.files, ...renameSources];
    filesChanged = changedFiles.length;
    prosePresent = t0.prosePresent; // gate deslop on the prose surface
    if (diff.diffOutput) {
      const lineStats = analyzeT1(diff.diffOutput, t0, rules).lineStats;
      linesChanged = lineStats.added + lineStats.deleted;
    }
  }
  const plan = checkFloors
    ? resolveReviewProportionality(config, gate, {
        scope: { filesChanged, linesChanged },
        changedFiles,
        sizeOutcome,
        hasFullLabel,
      })
    : null;
  const floorFired = plan !== null && (
    plan.floors.riskPath || plan.floors.sizeOutcome || plan.floors.ambiguity || plan.floors.unclassifiable
  );
  const staticResult = (recommendedAngles: string[] | null): AngleSelection => ({
    recommendedAngles,
    skippedAngles: [],
    reasons: {},
    dynamicAnglesActive: false,
    addedAngles: [],
    addedReasons: {},
  });
  // A fired floor refuses an explicit --angles override. Selection falls
  // through to the same tier/dynamic best-effort path as every other diff.
  // An explicit --angles set still gets the security-seam override.
  // An explicit empty set is returned unchanged so the writer's empty-selection
  // refusal still fires; the seam override must not turn it into a non-empty set.
  if (Array.isArray(explicitAngles) && !floorFired && explicitAngles.length === 0) {
    return staticResult([]);
  }
  if (Array.isArray(explicitAngles) && !floorFired) {
    return applySeamOverride(config, gate, diff, staticResult([...explicitAngles]), seamFirstRound);
  }
  const tierResult = resolveGateTier(config, gate, { changedFiles, filesChanged, linesChanged, hasFullLabel });
  if (tierResult.tier) {
    const configuredAngles = resolveGateAngles(config, gate) ?? [];
    let recommendedAngles = tierResult.angles!; // `!`: a tier match holds its angles
    // deslop is a prose-only angle. A docs-kind tier keeps it for prose
    // diffs, but that kind also matches exempt normative contracts
    // (skills/docs/**), so strip deslop when the diff touches no prose surface.
    if (recommendedAngles.includes("deslop") && prosePresent === false) {
      recommendedAngles = recommendedAngles.filter((a) => a !== "deslop");
    }
    const skippedAngles = configuredAngles.filter((a) => !recommendedAngles.includes(a));
    const reasons = Object.fromEntries(skippedAngles.map((a) => [a, `tier:${tierResult.tier}`]));
    return applySeamOverride(config, gate, diff, {
      recommendedAngles,
      skippedAngles,
      reasons,
      dynamicAnglesActive: true,
      addedAngles: [],
      addedReasons: {},
    }, seamFirstRound);
  }

  const gateConfig = resolveGateConfig(config, gate);
  const staticAngles = resolveGateAngles(config, gate);
  if (staticAngles === null) {
    return staticResult(null);
  }

  if (!gateConfig.dynamicAngles || !diff) {
    // No diff to select on (a thin briefing) or dynamic resolution explicitly
    // disabled by config: the static pool.
    return applySeamOverride(config, gate, diff, staticResult(staticAngles), seamFirstRound);
  }

  // Split into mandatory (always run) and candidate pool (dynamic selection)
  // staticAngles is already filtered by excludeAngles via resolveGateAngles
  const mandatory = new Set(gateConfig.mandatoryAngles);
  const candidatePool = staticAngles.filter(a => !mandatory.has(a));

  // Dynamic resolution
  const analysis = analyzeDiff({
    nameStatusOutput: diff.nameStatusOutput,
    diffOutput: diff.diffOutput,
    rules,
  });

  const categories = [...new Set(analysis.t1?.changeCategories ?? [])];
  // File kinds present in the diff, to honor a consumer angle's `kinds`
  // binding. classifyFile is the same classifier the categories above derive
  // from, so this adds no new classification surface.
  const fileKinds = [...new Set((analysis.t0?.files ?? []).map((f) => classifyFile(f, rules)))];

  // excludeAngles is a hard ceiling: computed once and reused both to cap the
  // additive anglePool and to filter mandatoryAngles below.
  const excluded = new Set(gateConfig.excludeAngles);
  const anglePool = gateConfig.additiveAngles
    ? resolveAnglePool(config).filter(a => !excluded.has(a))
    : undefined;

  const dynamicResult = resolveDynamicAngles({
    configuredAngles: candidatePool,
    changeCategories: categories,
    ambiguous: analysis.ambiguous,
    anglePool,
    angleDeclarations: gateConfig.angleCategoryBindings,
    fileKinds,
  });

  // Merge: mandatory always included (filtered by excludeAngles) + dynamically-selected
  // candidates + additively-selected catalog angles
  const filteredMandatory = gateConfig.mandatoryAngles.filter(a => !excluded.has(a));

  // An angle both mandatory AND additively recommended stays attributed to the
  // mandatory floor, not reported as "added" (the resolver has no concept of
  // mandatory, so this caller filters its output).
  const addedAngles = (dynamicResult.addedAngles ?? []).filter(a => !mandatory.has(a));
  const addedReasons = Object.fromEntries(
    Object.entries(dynamicResult.addedReasons ?? {}).filter(([a]) => !mandatory.has(a))
  );

  // Security-seam override: threat-model runs on a seam diff regardless of
  // `enabled: false` in a draft round (or a pre_approval round with no draft
  // round at the head), and is recorded as an added angle so the override is never silent.
  const seamOverride = seamFirstRound && SEAM_GATES.has(gate) && categories.includes("SECURITY_SENSITIVE_SEAM")
    && !filteredMandatory.includes(SECURITY_SEAM_ANGLE)
    && !dynamicResult.recommendedAngles.includes(SECURITY_SEAM_ANGLE)
    && !addedAngles.includes(SECURITY_SEAM_ANGLE);
  if (seamOverride) {
    addedAngles.push(SECURITY_SEAM_ANGLE);
    addedReasons[SECURITY_SEAM_ANGLE] = "SECURITY_SENSITIVE_SEAM";
  }

  // The degenerate check excludes the seam angle so it cannot narrow the set to threat-model alone.
  const mergedAngles = [...new Set([...filteredMandatory, ...dynamicResult.recommendedAngles, ...addedAngles.filter((a) => !seamOverride || a !== SECURITY_SEAM_ANGLE)])];

  // Degenerate-pool fail-closed: a gate whose configured pool holds neither a
  // mandatory nor an always-include angle (e.g. `angles: ["kiss"]`) can legally
  // resolve to zero angles for an unclassifiable diff. Never resolve zero
  // angles — fall back to the static pool (already excludeAngles-filtered).
  // The whole pool is selected, so nothing is skipped here; resolveGateAnglesDynamic still records
  // each config-disabled angle as dropped with reason config_disabled.
  const degenerateFallback = mergedAngles.length === 0;
  const recommendedAngles = degenerateFallback ? [...staticAngles] : mergedAngles;
  if (seamOverride && !recommendedAngles.includes(SECURITY_SEAM_ANGLE)) recommendedAngles.push(SECURITY_SEAM_ANGLE);
  const skippedAngles = (degenerateFallback ? [] : dynamicResult.skippedAngles).filter((a) => !(seamOverride && a === SECURITY_SEAM_ANGLE));
  const reasons = degenerateFallback ? {} : dynamicResult.reasons;

  return {
    recommendedAngles,
    skippedAngles,
    reasons,
    dynamicAnglesActive: true,
    addedAngles,
    addedReasons,
  };
}
