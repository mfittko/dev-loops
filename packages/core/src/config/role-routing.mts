/**
 * Role routing: the reviewer persona, model and execution settings of a role or gate angle.
 */
import { findAngleEntry } from "./config.mts";
import type { ConfigInput, ConfigLoadError } from "./config.mts";
import { trimmedOrNull } from "../loop/normalize.mts";

// Built-in tier aliases: a harness-neutral name (low/high) → a concrete
// per-harness model id; `null` means "inherit" (no model override, a genuine
// no-op on that harness). Pi ships null on every built-in tier, so zero-config
// resolution is a no-op on Pi until an operator sets concrete Pi ids.
// Both Claude tiers resolve to opus: Opus 5.5 is currently the most
// cost-efficient Claude model per task (fewer turns than sonnet on fixer runs).
// The low/high split stays so operators can retarget `low` with one line.
const BUILTIN_TIERS = Object.freeze({
  low: Object.freeze({ claude: "opus", pi: null }),
  high: Object.freeze({ claude: "opus", pi: null }),
});

// Built-in role→tier policy: routine subagents run on the low tier, planning
// (refiner) and critical review (review, incl. gate fan-out angles via their
// review persona) run high, and the conductor (dev-loop) inherits (no override).
const BUILTIN_ROLE_TIERS = Object.freeze({
  developer: "low",
  docs: "low",
  fixer: "low",
  quality: "low",
  refiner: "high",
  review: "high",
  // The pre-push reviewer (skills/docs/pre-pr-review-contract.md) runs one
  // fresh-context general-purpose reviewer before the first push. Default tier
  // is high (strongest): with zero config that resolves to opus on Claude and
  // null (inherit) on Pi. Operators opt into a concrete strong model per
  // harness via models.tiers/roleTiers.
  "pre-push-reviewer": "high",
  "dev-loop": "inherit",
  // The gate coordinator also inherits by default; a `roleTiers` entry retargets it.
  "gate-coordinator": "inherit",
  // Named here so a gate angle called `discussion` cannot set the model of the role.
  discussion: "inherit",
  // The second-model reviewer (ADR 4177) takes the other harness's value of this tier.
  "adversarial-reviewer": "high",
});

// ============================================================================
// Built-in persona registry — fallback for gate-review angle → reviewer
// persona resolution. Only the persona name is defined here; prompts and
// per-angle model overrides live on the angle's own config entry (see
// resolveReviewerRole).
// ============================================================================

export const BUILTIN_PERSONAS = Object.freeze(new Set([
  "scope", "coverage", "correctness", "docs", "deep", "dry", "kiss", "srp", "ocp", "lsp", "isp", "dip", "soc", "yagni",
  "contract-surface", "input-validation", "threat-model", "packaging-runtime", "state-concurrency", "renderer-security",
  "determinism", "acceptance-criteria", "deslop",
]));

const DEFAULT_REVIEWER_PERSONA = "default-reviewer";

// ============================================================================
// Role resolution
// ============================================================================

export interface RoleResolutionResult {
  /** Agent persona name to use. */
  persona: string;
  /** Effective model (null = use persona default). */
  model: string | null;
  /** Focused review instruction for this angle (null when fallback). */
  prompt: string | null;
  /** True when no specialized persona was found. */
  fallback: boolean;
}

/**
 * Resolve a tier alias to its per-harness concrete model, or `null`
 * (`inherit`/unmapped/absent → no override). Deep-merges the alias mapping so
 * a partial config override (e.g. `{ pi: "..." }`) preserves the untouched
 * built-in harness key rather than erasing the whole `{claude,pi}` mapping.
 */
function resolveTierMapping(config: ConfigInput, tierAlias: string | undefined, harness: "claude" | "pi") {
  if (!tierAlias || tierAlias === "inherit") return null;
  // cast: a custom alias reads no built-in mapping
  const builtinMapping = BUILTIN_TIERS[tierAlias as keyof typeof BUILTIN_TIERS];
  const configMapping = config?.models?.tiers?.[tierAlias];
  if (!builtinMapping && !configMapping) return null;
  const mapping = { ...builtinMapping, ...configMapping };
  const model = mapping[harness];
  return trimmedOrNull(model);
}

// The gate rendering of an angle's `developer-checklist`: the developer brief renders the same entry (issue 3396 ac:4).
const withChecklist = (prompt: string | null, checklist: string[] | undefined) => {
  if (!checklist?.length) return prompt;
  const block = `Checklist (the developer applies the same lines while writing):\n${checklist.map((line: string) => `- ${line}`).join("\n")}`;
  return typeof prompt === "string" ? `${prompt}\n\n${block}` : block;
};

/**
 * Resolve a gate angle name to a reviewer persona and model. Resolution:
 * the angle's own configured entry (findAngleEntry), else BUILTIN_PERSONAS,
 * applying any entry `model` override; an unknown angle falls back to the
 * default reviewer (still honoring a `model` override).
 *
 * `angle` is the gate angle / lens name.
 */
export function resolveReviewerRole(config: ConfigInput, angle: string | null | undefined): RoleResolutionResult {
  if (angle == null || angle === "") {
    return {
      persona: DEFAULT_REVIEWER_PERSONA,
      model: null,
      prompt: null,
      fallback: true,
    };
  }

  const entry = findAngleEntry(config, angle);
  const builtinPersona = BUILTIN_PERSONAS.has(angle) ? (angle === "docs" ? "docs" : "review") : null;
  const personaName = entry?.persona ?? builtinPersona;
  const modelOverride = entry?.model ?? null;

  if (personaName) {
    return {
      persona: personaName,
      model: modelOverride || null,
      prompt: withChecklist(entry?.prompt ?? null, entry?.["developer-checklist"]),
      fallback: false,
    };
  }

  // Unknown angle — fall back to default reviewer, but still apply model override
  return {
    persona: DEFAULT_REVIEWER_PERSONA,
    model: modelOverride || null,
    prompt: null,
    fallback: true,
  };
}

/**
 * Resolve the concrete model for a subagent role/angle on a given harness, or
 * `null` (inherit → pass no model override).
 *
 * Precedence:
 *   1. `kind: "angle"` (gate review dispatch): the angle's own `model` (Pi only;
 *      the string is harness-specific, so Claude ignores it), else its
 *      `tier`, else (Claude only) the repo's `models.roles.review` or
 *      `models.roleTiers.review`, else the built-in `review` tier; Pi and Codex
 *      skip the repo review fallback. `models.roles[angle]` and `models.roleTiers[angle]`
 *      are never read on this path; per-angle overrides live on `gates.<gate>.angles[]`
 *      (`model`, `tier`) — so a gate review runs at review
 *      quality even when the angle name collides with a routine role (e.g. the
 *      `docs` angle resolves high via `review`, not the `docs` writer's low tier).
 *   2. `kind: "role"`/absent (routine subagent): `models.roles[role]`, else
 *      `models.roleTiers[role]` (or the built-in role tier) mapped through
 *      `models.tiers`; `inherit`/absent/null → null. A non-role name falls back
 *      to its review persona's tier.
 *
 * Callers dispatching a gate angle whose name may collide with a routine role
 * (only `docs` today) MUST pass `kind: "angle"` to avoid the silent downgrade.
 *
 * Codex roles select harness-scoped settings; Codex angles still inherit.
 */
export function resolveRoleModel(config: ConfigInput, { role, harness, kind, gate }: { role?: string; harness?: string; kind?: "role" | "angle"; gate?: string } = {}): string | null {
  if (harness === "codex") return kind === "angle" || !role ? null : resolveRoleSettings(config, { role, harness }).model;
  if (!role || (harness !== "claude" && harness !== "pi")) return null;

  if (kind === "angle") {
    const entry = findAngleEntry(config, role, gate);
    // A concrete angle model is a harness-specific string (e.g. a gpt-* id on Pi), so Claude honors only the angle's tier.
    if (harness === "pi" && typeof entry?.model === "string" && entry.model.length > 0) return entry.model;
    // Claude only: the repo-level review override (models.roles.review / models.roleTiers.review) is the angle default.
    const reviewConcrete = harness === "claude" ? config?.models?.roles?.review : undefined;
    if (entry?.tier === undefined && typeof reviewConcrete === "string" && reviewConcrete.trim().length > 0) return reviewConcrete.trim();
    const tierAlias = entry?.tier ?? (harness === "claude" ? config?.models?.roleTiers?.review : undefined) ?? BUILTIN_ROLE_TIERS.review;
    return resolveTierMapping(config, tierAlias, harness);
  }

  // Concrete per-role override wins outright over any tier (role-keyed only).
  const concrete = config?.models?.roles?.[role];
  if (typeof concrete === "string" && concrete.trim().length > 0) {
    return concrete.trim();
  }

  // 2. Resolve a tier alias for this role.
  const roleTiers: Record<string, string | undefined> = { ...BUILTIN_ROLE_TIERS, ...(config?.models?.roleTiers ?? {}) };
  let tierAlias = roleTiers[role];
  if (tierAlias === undefined) {
    // Not a named role — treat as a gate angle and inherit its review
    // persona's tier (critical angles resolve high via the `review` persona).
    const { persona } = resolveReviewerRole(config, role);
    tierAlias = roleTiers[persona];
  }
  return resolveTierMapping(config, tierAlias, harness);
}

/**
 * Resolve the conductor model override from the merged config, or null when
 * unset (caller falls back to its own default).
 */
export function resolveConductorModel(config: ConfigInput): string | null {
  const raw = config?.models?.conductor;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return null;
}

interface ExecutionTarget {
  role?: string;
  harness?: string;
}

type BuiltinRole = keyof typeof BUILTIN_ROLE_TIERS;

type DispatchLoad = { config: ConfigInput; errors?: ConfigLoadError[] };

/** Codex selects only its conductor object; legacy concrete model policy stays isolated. */
export function resolveConductorSettings(config: ConfigInput, { harness }: { harness?: string } = {}) {
  if (harness !== "codex") throw new Error(`Conductor execution settings require harness codex; got ${JSON.stringify(harness)}`);
  const settings = config?.models?.harnesses?.codex?.conductor;
  return { model: settings?.model ?? null, reasoningEffort: settings?.reasoningEffort ?? null };
}

/** Select one Codex role object, never borrowing omitted fields from its tier. */
export function resolveRoleSettings(config: ConfigInput, { role, harness }: ExecutionTarget = {}) {
  if (harness !== "codex" || typeof role !== "string" || !role.trim()) throw new Error("Role execution settings require a nonempty role and harness codex");
  const codex = config?.models?.harnesses?.codex;
  const tier = config?.models?.roleTiers?.[role] ?? BUILTIN_ROLE_TIERS[role as BuiltinRole]; // cast: another role reads no built-in tier
  const settings = codex?.roles?.[role] ?? (tier !== "inherit" ? codex?.tiers?.[tier] : null);
  return { model: settings?.model ?? null, reasoningEffort: settings?.reasoningEffort ?? null };
}

export function resolveRoleDispatch(loadResult: DispatchLoad, { role, harness }: ExecutionTarget = {}) {
  return resolveExecutionDispatch(loadResult, { role, harness });
}

/** Shared config-only selection for initial native dispatch and emitted coordinators. */
export function resolveConductorDispatch(loadResult: DispatchLoad, { harness }: { harness?: string } = {}) {
  return resolveExecutionDispatch(loadResult, { harness });
}

function resolveExecutionDispatch(loadResult: DispatchLoad, { role, harness }: ExecutionTarget) {
  const configErrors = loadResult.errors ?? [];
  const config = configErrors.length ? null : loadResult.config;
  const settings = role === undefined ? resolveConductorSettings(config, { harness }) : resolveRoleSettings(config, { role, harness });
  return { ok: configErrors.length === 0, harness, ...(role === undefined ? { kind: "conductor" } : { kind: "role", role }), settings,
    nativeOverrides: configErrors.length ? {} : {
      ...(settings.model !== null ? { model: settings.model } : {}),
      ...(settings.reasoningEffort !== null ? { reasoning_effort: settings.reasoningEffort } : {}),
    }, configErrors };
}
