import { readFile } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { normalizeSeverity } from "../loop/gate-fanin.mjs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { classifyFile, compileClassifyRules, isDevLoopConfigSourcePath, matchesGlob } from "../analysis/diff-analyzer.mjs";
import { ChangeCategory, resolveDynamicAngles } from "../analysis/change-classifier.mjs";
export { CATEGORY_ANGLE_MAP } from "../analysis/change-classifier.mjs";
import { isClaudeHarness } from "../loop/run-context.mjs";
import { REVIEWER_UNIT_COMBINED_ANGLES_LIMIT, REVIEWER_UNIT_MAX_ANGLES } from "../loop/reviewer-unit-bound.mjs";
import { trimmedOrNull } from "../loop/normalize.mjs";

// ============================================================================
// Sub-schemas
// ============================================================================

// `strategy` and `inputSource` are bare single-value enums.
//
// `github-first` is a deprecated accepted alias for the canonical
// `tracker-first`, normalized before this parse (the schema only validates the
// canonical value), with a load-time warning in loadDevLoopConfig.
const StrategyConfig = z.enum(["local-first", "tracker-first"]).describe("Work-intake strategy: local-first starts from a repo plan file, tracker-first from a tracked issue (\"github-first\" is a deprecated accepted alias).");

const InputSourceConfig = z.enum(["tracker", "phase-docs"]).describe("Where local-first work reads its spec: the tracker issue body, or repo phase docs.");

// Built-in tier aliases: a harness-neutral name (low/high) → a concrete
// per-harness model id; `null` means "inherit" (no model override, a genuine
// no-op on that harness). Pi ships null on every built-in tier, so zero-config
// resolution is a no-op on Pi until an operator sets concrete Pi ids.
const BUILTIN_TIER_ALIASES = Object.freeze(["low", "high"]);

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

// A tier alias's per-harness concrete model. Either harness may be a concrete
// model id or `null` (inherit / no-op on that harness). strictObject rejects
// unknown harness keys.
const ModelTierMapping = z
  .strictObject({
    claude: z.string().trim().min(1).nullable().optional(),
    pi: z.string().trim().min(1).nullable().optional(),
  })
  // A tier mapping with both harnesses absent/null resolves to a null no-op on
  // every harness — a silent dead alias that roleTiers could reference. Require
  // at least one concrete harness model so an empty/all-null tier fails closed.
  .refine((m) => typeof m.claude === "string" || typeof m.pi === "string", {
    message: "tier mapping must set at least one of claude/pi to a non-null model id",
  });

/**
 * Reject `models.roleTiers` entries that reference a tier alias which is neither
 * a built-in alias (low/high), the literal "inherit", nor defined in this
 * legacy or Codex tier definitions. The loader defers alias checks until
 * layers are merged; standalone schema validation still checks references.
 * @param {Record<string, unknown>|undefined} models
 * @param {z.RefinementCtx} ctx
 */
function refineRoleTiers(models, ctx, { aliases = true } = {}) {
  for (const key of ["roleTiers", "roles"]) {
    if (Object.hasOwn(models?.[key] ?? {}, "pre-PR-reviewer")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key, "pre-PR-reviewer"],
        message: `role "pre-PR-reviewer" was renamed to "pre-push-reviewer"; update models.${key}`,
      });
    }
  }
  if (!aliases) return;
  const known = new Set([...BUILTIN_TIER_ALIASES, ...Object.keys(models?.tiers ?? {}), ...Object.keys(models?.harnesses?.codex?.tiers ?? {})]);
  for (const [role, tier] of Object.entries(models?.roleTiers ?? {})) {
    if (tier !== "inherit" && !known.has(tier)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["roleTiers", role],
        message: `unknown model tier alias "${tier}" — define it under models.tiers or models.harnesses.codex.tiers, use a built-in alias (${BUILTIN_TIER_ALIASES.join(", ")}), or "inherit"`,
      });
    }
  }
}

const CodexExecutionToken = z.string({ error: (issue) => `expected a Codex string token or null, got ${JSON.stringify(issue.input)}; correct the execution setting` })
  .regex(/\S/, { error: (issue) => `empty Codex token ${JSON.stringify(issue.input)}; use a nonempty execution setting or null to inherit` }).trim().nullable();
const CodexExecutionSettings = z.strictObject({
  model: CodexExecutionToken.optional(),
  reasoningEffort: CodexExecutionToken.optional(),
}).refine((settings) => Object.keys(settings).length > 0, "execution settings must set model or reasoningEffort (null clears a field)").meta({ minProperties: 1 });

const ModelsConfigBase = z.strictObject({
  harnesses: z.strictObject({ codex: z.strictObject({
    conductor: CodexExecutionSettings.optional(),
    roles: z.record(z.string().trim().min(1), CodexExecutionSettings).optional(),
    tiers: z.record(z.string().trim().min(1), CodexExecutionSettings).optional(),
  }) }).optional(),
  conductor: z.string().trim().min(1).describe("Model override for the conductor (dev-loop) session; absent = inherit the session model.").optional(),
  roles: z.record(z.string(), z.string().trim().min(1)).describe("Concrete per-role/angle model overrides (highest precedence, above tiers).").optional(),
  tiers: z.record(z.string().min(1), ModelTierMapping).describe("Tier alias → per-harness concrete model; null on a harness means inherit (no override).").optional(),
  roleTiers: z.record(z.string().min(1), z.string().trim().min(1)).describe("Role or gate angle → tier alias: a built-in alias (low, high), a custom models.tiers alias, or \"inherit\".").optional(),
});

const ModelsConfig = ModelsConfigBase.superRefine(refineRoleTiers);

/** Roles that may take `extraTools`; hooks enforce no boundary that an MCP tool could bypass. */
export const EXTRA_TOOLS_ROLES = Object.freeze(["developer", "fixer", "refiner"]);
const EXTRA_TOOLS_GUARDED_ROLES = Object.freeze(["judge", "review", "gate-coordinator", "dev-loop"]);
const EXTRA_TOOL_ENTRY_RE = /^mcp__[A-Za-z0-9_-]+(__([A-Za-z0-9_-]+|\*))?$/;

const ExtraToolsConfig = z
  .record(
    z.string(),
    z
      .array(z.string().regex(EXTRA_TOOL_ENTRY_RE, "extraTools entries must be MCP tools: mcp__<server>, mcp__<server>__* or mcp__<server>__<tool>"))
      .min(1)
      .max(16)
      .refine((entries) => new Set(entries).size === entries.length, { message: "extraTools entries must be unique" }),
  )
  .superRefine((extraTools, ctx) => {
    for (const role of Object.keys(extraTools)) {
      if (EXTRA_TOOLS_ROLES.includes(role)) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [role],
        message: EXTRA_TOOLS_GUARDED_ROLES.includes(role)
          ? `role "${role}" is hook-guarded and cannot take extra tools`
          : `role "${role}" does not support extraTools`,
      });
    }
  });

const ExtraToolsGuidanceConfig = z.record(
  z.string().regex(EXTRA_TOOL_ENTRY_RE, "extraToolsGuidance keys must be MCP tool entries: mcp__<server>, mcp__<server>__* or mcp__<server>__<tool>"),
  z.string().min(1, "extraToolsGuidance values must be non-empty").max(2000, "extraToolsGuidance values must be at most 2000 characters")
    .refine((value) => value === "" || value.trim().length > 0, "extraToolsGuidance values must be non-empty")
    .refine((value) => !/[\r\n\v\f\u0085\u2028\u2029]/.test(value), "extraToolsGuidance values must be a single line"),
);

/** Each guidance key must equal an `extraTools` entry that at least one role lists. */
function refineExtraToolsGuidanceKeys(config, ctx) {
  const guidance = config.extraToolsGuidance;
  if (!guidance) return;
  const listed = new Set(Object.values(config.extraTools ?? {}).flat());
  for (const key of Object.keys(guidance)) {
    if (listed.has(key)) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["extraToolsGuidance", key],
      message: `extraToolsGuidance key "${key}" matches no extraTools entry`,
    });
  }
}

const LowSignalConfig = z.strictObject({
  enabled: z.boolean().default(false).describe("Stop Copilot rounds early once they stop producing signal."),
  roundThreshold: z.number().int().nonnegative().default(3).describe("Rounds counted toward the low-signal stop decision."),
  maxComments: z.number().int().nonnegative().default(2).describe("A round with at most this many comments counts as low-signal."),
});

const RefinementPersonaConfig = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "persona id must be lowercase letters, digits and hyphens, starting with a letter or digit").describe("Unique persona id."),
  device: z.enum(["desktop", "phone"]).describe("Device the persona uses."),
  brief: z.string().trim().min(1).describe("Instructions that describe how the persona uses the product."),
});

const RefinementConfig = z.strictObject({
  fanOut: z.number().int().min(1).max(10).describe("Parallel reviewers per refinement round."),
  mode: z.enum(["parallel", "sequential"]).describe("Whether refinement reviewers run in parallel or one after another."),
  maxCopilotRounds: z.number().int().nonnegative().default(5).describe("Automated Copilot review rounds before converging; 0 disables Copilot review."),
  lowSignal: LowSignalConfig.optional().describe("Early-stop policy for low-signal Copilot rounds."),
  roles: z.array(z.string().trim().min(1)).describe("Angle names whose prompts the grill gives to its one fresh review agent (the simplicity review).").optional(),
  personas: z.array(RefinementPersonaConfig).max(10).superRefine((list, ctx) => {
    const seen = new Set();
    list.forEach((p, i) => {
      if (seen.has(p.id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: `duplicate persona id "${p.id}"; fix or remove the entry` });
      seen.add(p.id);
    });
  }).describe("Personas the grill UX study runs, one fresh review agent each; an empty list skips the study.").optional(),
  secondModel: z.literal("pi").describe("Lets an --auto grill led by Claude Code send its open technical questions once to the refiner model on pi; without the key nothing is sent.").optional(),
});

// Per-angle surface scope: how much of the gate-context bundle an angle needs
// (see the `scope` describe on GateAngleEntry). resolveGateAngleScope fails
// open to "full" for an unknown/missing value — a narrow scope is an opt-in
// cost saving, never a silently-enforced information cut.
export const GATE_ANGLE_SCOPES = Object.freeze(["full", "changed-files", "docs-only"]);

// Change-category and file-kind vocabularies a consumer angle can bind to.
// CHANGE_CATEGORY_NAMES mirrors ChangeCategory; FILE_KIND_NAMES mirrors
// classifyFile()'s output range. Both feed z.enum so an unknown name is
// rejected fail-closed at validation instead of silently never matching.
const CHANGE_CATEGORY_NAMES = Object.freeze(Object.values(ChangeCategory));
const FILE_KIND_NAMES = Object.freeze(["code", "docs", "config", "test", "ci", "asset", "unknown"]);

// One review angle: a bare string is sugar for `{ name }`; the fields are
// documented on the schema below. mergeConfigLayers merges these arrays BY
// `name` across config layers, so a later layer can add or disable a single
// angle without restating the whole list. Preprocessing the string→object wrap
// BEFORE validation (rather than a z.union) means every malformed entry
// validates against this ONE object schema, so a bad field reports its own
// actionable path/message (`gates.draft.angles.1.mandatory: ...`) instead of
// zod's opaque invalid_union "Invalid input".
const GateAngleEntry = z.preprocess(
  (v) => (typeof v === "string" ? { name: v } : v),
  z.strictObject({
    name: z.string().trim().min(1),
    mandatory: z.boolean().optional().describe("Always run this angle, regardless of diff-based dynamic selection."),
    enabled: z.boolean().optional().describe("Set false to drop this angle from the resolved list (a later config layer disabling a base angle)."),
    persona: z.string().trim().min(1).optional().describe("Reviewer persona for this angle."),
    prompt: z.string().min(1).optional().describe("Short focused instruction for the reviewer agent — what to look for and how to judge this angle."),
    model: z.string().trim().min(1).optional().describe("Concrete model override for this angle. Applies on Pi only; Claude honors the angle tier and Codex inherits."),
    tier: z.string().trim().min(1).optional().describe("Model tier alias for this angle. On Pi it applies when `model` is absent, Claude always applies it, and Codex inherits."),
    scope: z.enum(GATE_ANGLE_SCOPES).optional().describe("Surface scope this angle needs: full (default), changed-files (diff without the adjacent-code bundle or its changed-files/adjacent-file summary section), or docs-only (doc-file paths only; the diff stays the required diff read). Unknown/omitted resolves to full."),
    readsPrBody: z.boolean().optional().describe("Declare that this angle reads the PR body, so a PR-body-only edit re-runs its dispatch unit (GATE-EXEC-BODY-ONLY-RERUN). An angle whose prompt names the PR body or PR description is body-reading without it."),
    categories: z.array(z.enum(CHANGE_CATEGORY_NAMES)).min(1).optional().describe("Change categories (e.g. LOGIC_CHANGE, CONFIG_ONLY, SECURITY_SENSITIVE_SEAM) that dynamically SELECT this consumer angle by diff, so it need not be forced mandatory. Unknown names are rejected fail-closed."),
    kinds: z.array(z.enum(FILE_KIND_NAMES)).min(1).optional().describe("File kinds (code/config/test/ci/docs/asset/unknown, classifyFile output) that dynamically SELECT this consumer angle by diff. Unknown names are rejected fail-closed."),
    "developer-checklist": z.array(z.string().regex(/^[A-Z]+\d+: \S/u)).min(1).optional().describe("Developer checklist lines for this angle, each `<ID>: <text>`. `resolveReviewerRole` renders the lines into the draft_gate angle prompt."),
  }),
);

// Diff-class kinds a tier's `match` can name — exactly classifyFile()'s
// output range (../analysis/diff-analyzer.mjs), so a tier config can never
// name a kind the classifier could not produce.
const GateTierMatchKind = z.enum(FILE_KIND_NAMES);

// Repository classification rules (the `classify` key). The kinds a repository
// can map files to; `unknown` is a classifier output only. `asset` is also a
// valid angle/tier kind (see FILE_KIND_NAMES).
const CLASSIFY_KIND_NAMES = Object.freeze(["code", "docs", "config", "test", "ci", "asset"]);

// Repo-relative glob shared by `classify.paths` and `validation.paths`.
const RepoRelativeGlob = z.string().min(1)
  .refine((v) => {
    const n = v.replaceAll("\\", "/");
    return n === n.trim() && !n.startsWith("./") && !n.startsWith("/") && !n.endsWith("/")
      && n.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
  }, "pattern must be repo-relative: no surrounding whitespace, no leading './' or '/', no trailing '/', and no empty, '.' or '..' segments")
  .describe("Glob (`**/`, `**`, `*` within one segment, everything else literal) anchored to the whole repo-relative path; case-sensitive. Must be repo-relative: no surrounding whitespace, no leading `./` or `/`, no trailing `/`, and no empty, `.` or `..` segments.");

const ClassifyExtension = z.string().regex(/^\.[^./\\\s]+$/, "extension must start with '.' and contain no whitespace, '/', '\\' or further '.'").transform((v) => v.toLowerCase());

const ClassifyConfig = z
  .strictObject({
    extensions: z
      .strictObject(Object.fromEntries(CLASSIFY_KIND_NAMES.map((kind) => [kind, z.array(ClassifyExtension).min(1).optional()])))
      .superRefine((extensions, ctx) => {
        const seen = new Map();
        for (const [kind, list] of Object.entries(extensions)) {
          for (const ext of list ?? []) {
            const key = ext.toLowerCase();
            if (seen.has(key) && seen.get(key) !== kind) {
              ctx.addIssue({ code: z.ZodIssueCode.custom, message: `extension ${key} is mapped to both ${seen.get(key)} and ${kind}` });
            }
            seen.set(key, kind);
          }
        }
      })
      .describe("File extensions mapped to a kind (code, docs, config, test, ci, asset). Matched case-insensitively on the file's last extension; the same extension under two kinds is rejected.")
      .optional(),
    paths: z
      .array(z.strictObject({
        pattern: RepoRelativeGlob,
        kind: z.enum(CLASSIFY_KIND_NAMES).describe("Kind assigned to files matching the pattern."),
      }))
      .describe("Path rules; the first matching entry wins and beats `extensions` and the built-in tables.")
      .optional(),
  })
  .describe("Repository file-classification rules. Precedence: first matching `paths` entry, then `extensions`, then built-in tables. `.github/` paths stay ci and dev-loop config sources stay config. A later config layer replaces `extensions` and `paths` as whole values. Requires a dev-loops CLI that knows the `classify` key.");

// Validation resolution (ADR 0137, amends 0105). Commands come only from the
// repo's own config, never from PR content, and run through `sh -c`.
const ValidationCommand = z.string().trim().min(1).max(500)
  .regex(/^[^\p{Cc}]+$/u, "command must be one line with no control characters");

const ChangelogConfig = z.strictObject({
  required: z.boolean().describe("`true` enforces the dev-loops changelog completeness rule (a `changes/<slug>.md` fragment or a `CHANGELOG.md` `## Unreleased` item) before PR creation and in `test:docs`. Default `false`: the rule is skipped.").optional(),
}).describe("Changelog completeness opt-in. Only `required: true` enables the check; file presence never does. Only the `.devloops` family file is read; the key has no effect in `.pi/dev-loop/defaults.*` or the extension defaults.");

export const CiConfig = z.strictObject({
  headsNeverCheckless: z.boolean().default(false).describe("`true` declares that every PR head of this repository gains at least one mandatory workflow. The PR CI watcher then never settles a head with no checks (`ciStatus none`) as success; it keeps waiting and ends in `timeout` when no check appears. `verify-fixer-disposition.mjs` then refuses a check-less head as `ci_pending`. Default `false`: a check-less head settles success after the two-poll grace."),
}).describe("CI watcher facts about this repository.");

export const ValidationConfig = z
  .strictObject({
    mode: z.enum(["ci-only", "local"]).describe("`ci-only` (default): current-head CI is the only full-validation authority; the gate records a complete `ci-authoritative` artifact and runs no local suite. `local`: the gate runs the full suite locally (`fullCommand`, else the package.json `verify` script).").optional(),
    fullCommand: ValidationCommand.describe("Optional full-validation command for `local` mode, run through `sh -c` at the repo root (for example `cargo test`). Without it, `local` mode runs the package.json `verify` script through Bun.").optional(),
    paths: z.array(z.strictObject({
      match: z.union([RepoRelativeGlob, z.array(RepoRelativeGlob).min(1)]).describe("Glob or globs this rule covers."),
      surface: z.string().min(1).describe("Surface name. Fully mapped change sets combine checks across surfaces."),
      commands: z.array(ValidationCommand).describe("Targeted worker commands. `{path}` expands to each matching changed path, which must use only [A-Za-z0-9._/-]. An empty list pins matching paths to full validation."),
      gateSuites: z.array(z.string().min(1)).describe("Explicit gate `--suite` names; `bun run <name>` commands add theirs.").optional(),
    })).describe("Ordered, first-match-wins path-to-command map for targeted worker checks (`resolveTargetedValidation`). When every path maps to non-empty commands, use the sorted, deduplicated union of commands and gateSuites across surfaces. An unmapped, empty-command or unsafe templated path needs full validation.").optional(),
  })
  .describe("Validation resolution: gate mode, optional full command, and a path-to-command map. Only the `.devloops` family file is read; the key has no effect in `.pi/dev-loop/defaults.*`. Requires a dev-loops CLI that knows the `validation` key.");

// A tier's match conditions: EVERY changed file's kind must be in `kinds`
// (when set), EVERY changed file must sit inside `paths` (when set) AND the
// change must stay within `maxFiles`/`maxLines` (when set). At least one
// condition is required — a bare `{}` would match every diff unconditionally,
// which is never the intent of an explicit tier entry.
const GateTierMatch = z
  .strictObject({
    kinds: z.array(GateTierMatchKind).min(1).describe("Changed-file kinds this tier matches; every changed file's classifyFile() kind must be in this set.").optional(),
    paths: z.array(z.string().trim().min(1)).min(1).describe("Glob patterns; the tier matches only when every changed file sits inside one of them and no changed file touches a risk path (the shipped denylist plus localImplementation.lightMode.riskPaths).").optional(),
    maxFiles: z.number().int().min(1).describe("Match only when the change touches at most this many files.").optional(),
    maxLines: z.number().int().min(1).describe("Match only when the change stays within this many changed lines.").optional(),
  })
  .superRefine((match, ctx) => {
    if (match.kinds === undefined && match.paths === undefined && match.maxFiles === undefined && match.maxLines === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "match must set at least one of kinds, paths, maxFiles, maxLines",
      });
    }
  });

// One diff-class angle tier: a fixed angle set applied instead of dynamic
// subtractive/additive reduction when `match` holds. See resolveGateTier.
const GateTier = z.strictObject({
  name: z.string().trim().min(1).describe("Tier name; surfaces as the tier:<name> resolution reason."),
  match: GateTierMatch.describe("Diff-class conditions that select this tier."),
  angles: z.array(z.string().trim().min(1)).min(1).describe("Angle set this tier resolves to when matched; unioned with the gate's mandatory angles."),
});

const GateDynamicConfig = z.strictObject({
  // Diff-driven dynamic angle PRUNING, ON by default. mandatory:true angles
  // stay a hard always-run floor. Uncertainty never widens the set.
  subtractive: z.boolean().default(true).describe("Enable diff-driven dynamic angle PRUNING for this gate (ON by default; set false to restore the full static angle pool). Was gates.<gate>.dynamicAngles."),
  // Additive counterpart to the subtractive path: when true, the
  // context-builder may also ADD catalog angles (from resolveAnglePool) that
  // change-category heuristics recommend. Default false preserves the
  // subtractive-only behavior.
  additive: z.boolean().default(false).describe("Allow diff-driven addition of catalog angles beyond this gate's configured pool (was gates.<gate>.additiveAngles)."),
});

// One unified gate schema for draft/preApproval/spike: for spike,
// blockCleanOnFindingSeverities and dynamic.additive are accepted but INERT
// (a findings-doc deliverable has no clean-verdict escalation or additive pool).
// Single source for the blockCleanOnFindingSeverities vocabulary: the schema
// enum consumes these spellings verbatim and resolveGateConfig's fail-closed
// guard exact-matches raw entries against the same list, so the guard's accept
// set is byte-identical to the schema's. Exported so the vocabulary contract
// test (test/contracts/gate-severity-vocabulary-contract.test.mjs) pins this
// list against SEVERITY_ORDER + LEGACY_SEVERITY_ALIASES (@dev-loops/core/loop/
// gate-fanin): a new defect severity or legacy alias that skips this trio must
// fail that test rather than leave the enum silently stale.
export const BLOCKING_SEVERITY_SPELLINGS = Object.freeze(["high", "medium", "low", "must-fix", "worth-fixing-now", "nice-to-have", "defer"]);
const BLOCKING_SEVERITY_SPELLING_SET = new Set(BLOCKING_SEVERITY_SPELLINGS);

// Render an offending config value for a refusal message without letting the
// renderer itself throw (JSON.stringify raises on BigInt/circular; String()
// can throw on exotic values) — an unrenderable value gets a literal
// placeholder so the refusal always surfaces as the refusal.
function formatConfigValue(value) {
  try {
    const rendered = JSON.stringify(value);
    return rendered === undefined ? String(value) : rendered;
  } catch {
    try {
      return String(value);
    } catch {
      return "<unrenderable value>";
    }
  }
}

// The three GatesConfig keys whose value is a GateConfig (carries its own
// blockCleanOnFindingSeverities); a fourth would need both this and the gates
// object below updated.
const GATE_KEYS = Object.freeze(/** @type {const} */ (["draft", "preApproval", "spike"]));

const GateConfig = z.strictObject({
  angles: z.array(GateAngleEntry).optional().describe("Review lenses this gate fans out to. A bare string is sugar for { name }; an object may set mandatory/enabled/persona/prompt/model/tier/scope/categories/kinds/developer-checklist."),
  dynamic: GateDynamicConfig.optional().describe("Diff-driven dynamic angle selection policy for this gate."),
  required: z.boolean().default(true).describe("Whether this gate must run."),
  requireCi: z.boolean().default(true).describe("Per-gate CI prerequisite (default true): the gate requires green CI on the current head; false opts this gate out of the CI precondition entirely, including a real failure."),
  // Defect severities only — "question"/"nit" are non-defect categories that
  // never block a clean verdict by severity (their own answered/defer
  // dispositions decide their fate).
  blockCleanOnFindingSeverities: z
    .array(z.enum(/** @type {[string, ...string[]]} */ (BLOCKING_SEVERITY_SPELLINGS)))
    .min(1)
    .default(["high"])
    .describe("Defect finding severities that block a clean gate verdict only when the round is not fully judged; a fully judged round is decided by the judge's act dispositions instead (high/medium/low only — \"question\"/\"nit\" are non-defect categories and never block by severity). \"must-fix\" is the deprecated legacy spelling of \"high\", \"worth-fixing-now\" of \"medium\", and \"nice-to-have\"/\"defer\" of \"low\"; consumers normalize them."),
  // No schema-level `.default()`: a default would fill this key on every config
  // LAYER independently (each is parsed before merging), permanently shadowing
  // a layer that sets only the deprecated `worthFixingNowFixWindow` alias.
  // resolveGateConfig applies the built-in fallback (3) after checking both.
  mediumFixWindow: z.number().int().nonnegative().optional().describe("Per-gate medium fix window: the number of rounds the judge weighs an open medium finding for an in-gate fix. The window is an input to the judge's act, defer or reject decision, never applied by code, and never defers a finding by itself. high is exempt (never defers). Default 3."),
  worthFixingNowFixWindow: z.number().int().nonnegative().optional().describe("Deprecated alias for mediumFixWindow (pre-rename key name); mediumFixWindow wins when both are set."),
  // No schema-level `.default()` for the same reason as mediumFixWindow above:
  // a default would fill this key on every config layer independently and
  // shadow a layer that sets only this key. resolveGateConfig applies the
  // built-in fallback ("medium") when the key is absent on the resolved gate.
  inlineSeverityFloor: z.enum(["medium", "low", "nit"]).optional().describe(
    "Lowest defect severity still posted as an inline resolvable review thread. Valid values: \"medium\" (default), \"low\", \"nit\" — the floor can never be raised above \"medium\". A locatable finding at or above the floor keeps its inline thread on a create. In the verdict body, a judge-act finding and a blocking-severity finding are always visible; a finding with no judge disposition is visible when it is at or above the floor; every other finding folds into the single collapsed Details block, grouped by disposition (GATE-COMMENT-INLINE-SEVERITY-FLOOR). A \"question\" always posts inline regardless of this floor (it must keep its resolvable thread to block gate-close until answered). Lower it (e.g. \"low\" or \"nit\") to make lower-severity unjudged findings visible and to restore their inline threads."
  ),
  // Ordered, first-match-wins diff-class angle tiers (see resolveGateTier).
  // Absent/empty = tiers never apply.
  tiers: z.array(GateTier).min(1).describe("Ordered, first-match-wins diff-class angle tiers for this gate. When the first-matching tier's angle set is inside the gate's angle pool, it replaces dynamic angle reduction for that diff class.").optional(),
});

// Only the draft and preApproval gates read maxReviewRounds, so only they accept it.
// No schema-level `.default()` (same layer-shadowing hazard); resolveGateConfig applies 2 on both.
const DraftGateConfig = GateConfig.extend({
  maxReviewRounds: z.number().int().nonnegative().optional().describe("Round cap for the draft and pre-approval gates: a round whose count of completed judged rounds reaches this number is past the cap, and past the cap round only a security high or a named human decision blocks with round_cap_reached (GATE-EXEC-SOFT-CAP); other act items go to the fixer, and on both gates the two rounds after the cap round run as scoped rounds and a later round goes to the operator (GATE-EXEC-CAP-BRAKES). 0 disables the cap. Default 2."),
});

// One named group of angles dispatched together onto a single reviewer under
// grouped fan-out. `name` is recorded as the shared reviewer's
// provenance `group` (see resolveFanoutGroups / fanoutReviewerPairingError).
const FanoutGroup = z.strictObject({
  name: z.string().trim().min(1).describe("Group name; recorded as the shared reviewer's provenance `group` when this group dispatches."),
  angles: z.array(z.string().trim().min(1)).min(1).describe("Angle names batched onto one reviewer when this group resolves."),
});

// Angle-dispatch fan-out policy (two-knob dispatch bounds). grouped
// (default) batches related angles onto one reviewer per group; per-angle emits
// one reviewer per angle (bypasses configured groups). gate:full forces the full
// angle set upstream (resolveGateTier) and dispatches GROUPED here (ADR 0048).
//   maxAnglesPerGroup (N, default 5, min 1) — leftover ungrouped angles
//     auto-chunk into units of ≤N after configured groups match.
//   maxConcurrent (M, default 5, min 1) — at most M dispatch units per wave
//     (scheduleFanoutWaves).
// An angle in no configured group joins the auto-chunked leftover pool.
// One size tier of gates.fanout.sizeTiers: a round whose weighted logic LOC is
// at or below maxWholeLogicLoc packs whole base units into dispatch units of at
// most maxAnglesPerUnit angles (resolveFanoutSizeTier, ADR 0278).
const FanoutSizeTier = z.strictObject({
  maxWholeLogicLoc: z.number().int().min(0).describe("Weighted whole logic LOC ceiling of this tier: the round uses the first tier whose ceiling is at or above its wholeLogicLoc."),
  maxAnglesPerUnit: z.number().int().min(REVIEWER_UNIT_MAX_ANGLES).max(REVIEWER_UNIT_COMBINED_ANGLES_LIMIT).describe(`Max angles per packed dispatch unit for a round in this tier (${REVIEWER_UNIT_MAX_ANGLES} to ${REVIEWER_UNIT_COMBINED_ANGLES_LIMIT}).`),
  maxFiles: z.number().int().min(0).optional().describe("Optional non-doc file-count ceiling (countLightModeFiles); a round above it keeps existing grouping. Absent means no file-count limit; localImplementation.lightMode.maxFiles is never reused."),
});

const FanoutConfig = z.strictObject({
  sizeTiers: z.array(FanoutSizeTier).optional().describe("Ordered size tiers (strictly ascending maxWholeLogicLoc) that pack more angles per review unit on draft_gate and pre_approval_gate. The shipped defaults set one tier; an empty list keeps existing grouping at the default bound. mode: per-angle keeps one unit per angle."),
  mode: z.enum(["grouped", "per-angle"]).default("grouped").describe("Angle dispatch mode: grouped batches related angles onto one reviewer each (default); per-angle bypasses the configured-groups table and emits one singleton unit per angle (the original full-scrutiny shape). per-angle is equivalent to maxAnglesPerGroup: 1 in dispatch unit size ONLY when no configured multi-angle group matches a resolved angle; otherwise per-angle bypasses configured groups while maxAnglesPerGroup: 1 honors them (matched first, never split)."),
  groups: z.array(FanoutGroup).optional().describe("Static named angle groups consulted in grouped mode. An angle absent from every group joins the auto-chunked leftover pool (chunked into units of ≤maxAnglesPerGroup)."),
  maxAnglesPerGroup: z.number().int().min(1).default(5).describe("Max angles per auto-chunked dispatch unit for leftover ungrouped angles (default 5, min 1). Configured groups are matched first and never split by this knob; mode: per-angle bypasses the table entirely (one singleton per angle)."),
  maxConcurrent: z.number().int().min(1).default(5).describe("Max dispatch units (groups) the conductor dispatches concurrently per wave (default 5, min 1). The wave plan is emitted by write-gate-context.mjs via scheduleFanoutWaves (scheduleParallelWaves). Ignored when sequential is true (which forces one unit per wave)."),
  sequential: z.boolean().default(false).describe("Dispatch heavy reviewers one at a time (serial) instead of wave-by-wave parallel (issue #1726). When true, effective fan-out concurrency is one dispatch unit per wave regardless of maxConcurrent, so each heavy reviewer completes and writes its evidence artifact before the next starts. Distinct reviewers, real fan-in/ledger, and provenance are unchanged — this only bounds dispatch concurrency. Default false keeps shipped behaviour unchanged for other harnesses/repos (cross-harness non-regression #1086); a repo sets it in .devloops to bound concurrency for all its PRs."),
});

// Reviewer-diff shaping (global, applies on every gate). excludeGlobs drops
// matching file blocks from the required filtered `diff` read on top of the
// built-in defaults; the raw diff keeps them as the optional `raw-diff` read.
const ReviewDiffConfig = z.strictObject({
  excludeGlobs: z.array(z.string().trim().min(1)).default([]).describe("Globs whose file blocks are dropped from the required filtered reviewer diff on every gate, on top of the built-in defaults (lockfiles, vendored trees). The raw diff keeps them as the optional raw-diff read, and the evidence file lists each excluded path with its reason. Default empty."),
});

// Adaptive reviewer-context expansion (global, applies on every gate): the
// per-round caps on the importers and sibling functions added for a changed
// exported function, state writer or guard, and on the references files.
const ContextExpansionConfig = z.strictObject({
  maxFiles: z.number().int().min(0).default(6).describe("Max files the per-round context expansion adds (importers, sibling-function files and references files). Default 6; 0 disables the expansion and the references search."),
  maxBytes: z.number().int().min(0).default(98304).describe("Max total bytes the per-round context expansion adds, counted from the sibling-function source and the importer and references file sizes. Default 98304 (96 KiB); 0 disables the expansion and the references search."),
});

/**
 * The reserved synthetic packed-bin name shape. Every bin `packDispatchUnits`
 * generates (including a one-member bin) is named `packed:sha256:<64 lowercase
 * hex>`, and `isPackedUnitName` infers a unit's packed origin from exactly this
 * shape — so a configured `gates.fanout.groups[].name` matching it would make
 * `expandDispatchUnits`/`dispatchUnitScope` give an ordinary one-angle group
 * packed-bin scope semantics, and a crafted name could collide with a generated
 * packed identity. This literal is re-declared here (not imported from
 * `scripts/github/_dispatch-units.mjs`, which core must not depend on — see
 * test/core-runtime-boundary.test.mjs) with the owner named for the mirror; a
 * test asserts both declarations agree on the same sample names so they cannot
 * drift. Mirrors the local re-declaration precedent in
 * packages/core/src/loop/reviewer-unit-bound.mjs.
 */
export const RESERVED_PACKED_FANOUT_GROUP_NAME_RE = /^packed:sha256:[0-9a-f]{64}$/;

/**
 * Reject two `gates.fanout.groups` entries sharing one `name` — they would
 * resolve to two dispatch units with the same reviewer-sentinel scope
 * (resolveFanoutGroups keys the scope by group name) — and reject a group whose
 * `name` matches the reserved synthetic packed-bin shape
 * (RESERVED_PACKED_FANOUT_GROUP_NAME_RE), which would silently inherit
 * packed-bin scope semantics and could collide with a generated packed
 * identity. Both are rejected at config-validation time rather than letting
 * them degrade silently at dispatch time. Applied via `.superRefine` where
 * `FanoutConfig` is used (zod v4 rejects `.partial()` on a schema that already
 * carries a refinement), not on `FanoutConfig` itself.
 * @param {{ groups?: Array<{ name: string }> }} val
 * @param {import("zod").RefinementCtx} ctx
 */
function rejectInvalidFanoutGroupNames(val, ctx) {
  if (!Array.isArray(val.groups)) return;
  const seen = new Set();
  for (const [index, group] of val.groups.entries()) {
    if (seen.has(group.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["groups", index, "name"],
        message: `duplicate gates.fanout.groups name "${group.name}"`,
      });
    }
    if (typeof group.name === "string" && RESERVED_PACKED_FANOUT_GROUP_NAME_RE.test(group.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["groups", index, "name"],
        message: `gates.fanout.groups name "${group.name}" is in the reserved packed-bin namespace packed:sha256:<64 lowercase hex>; that shape is not usable as a configured group name`,
      });
    }
    seen.add(group.name);
  }
}

/**
 * Reject tiers whose `maxWholeLogicLoc` is not strictly ascending (first-match
 * selection needs a deterministic order). `mode: per-angle` with a tier is
 * valid: the resolver keeps one unit per angle (`per_angle_mode`).
 * @param {{ sizeTiers?: Array<{ maxWholeLogicLoc: number }> }} val
 * @param {import("zod").RefinementCtx} ctx
 */
function rejectInvalidFanoutSizeTiers(val, ctx) {
  if (!Array.isArray(val.sizeTiers)) return;
  val.sizeTiers.forEach((tier, index) => {
    if (index > 0 && !(tier.maxWholeLogicLoc > val.sizeTiers[index - 1].maxWholeLogicLoc)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sizeTiers", index, "maxWholeLogicLoc"], message: "gates.fanout.sizeTiers maxWholeLogicLoc must be strictly ascending" });
    }
  });
}

// Fail-closed PR size budget (see check-size-budget.mjs's pure computation).
// `patterns` classifies a changed file into t1/t3 by path glob; the default
// tier is implicit (no `patterns`). `sliceHardLoc` (t1 only) caps the T1-slice
// LOC, not the whole-PR LOC. t3's softLoc/waiverLoc replace the default
// thresholds only when every logic LOC of the diff sits in t3. Per-tier
// softLoc/waiverLoc on t1 and sliceHardLoc on t3 are not honored by
// computeSizeBudget, so they stay OUT of the schema rather than shipping as
// inert accepted-but-ignored knobs.
const SizeTierConfig = z.strictObject({
  patterns: z.array(z.string().trim().min(1)).optional().describe("Glob-style path patterns; a changed file matching one resolves to this tier."),
  softLoc: z.number().int().positive().nullable().optional().describe("Escalate above this many logic LOC; null disables the soft threshold for this tier."),
  waiverLoc: z.number().int().positive().nullable().optional().describe("Escalate (fresh head-pinned merge approval) above this many logic LOC; null disables this threshold for this tier."),
  sliceHardLoc: z.number().int().positive().optional().describe("T1 only: escalate (fresh head-pinned merge approval) above this many T1-slice logic LOC."),
});

const SizeTiersConfig = z.strictObject({
  default: SizeTierConfig.omit({ patterns: true, sliceHardLoc: true }).default({ softLoc: 400, waiverLoc: 1500 }).describe("Fallback tier applied to every changed file that matches no t1/t3 pattern."),
  t1: SizeTierConfig.omit({ softLoc: true, waiverLoc: true }).optional().describe("Risk-slice tier (money/auth/shared/ungated paths). Empty by default — a repo defines its own patterns; the T1 slice is computed separately from whole-PR LOC."),
  t3: SizeTierConfig.pick({ patterns: true, softLoc: true, waiverLoc: true }).optional().describe("Relaxed tier (e.g. scaffold/template clones). Empty by default — a repo defines its own patterns; the absolute ceiling still applies. softLoc/waiverLoc replace the default thresholds only when every logic LOC of the diff falls in t3."),
});

const SizePlanningBandConfig = z.strictObject({
  minLoc: z.number().int().min(0).default(150).describe("Has no effect: PLAN-SIZE-BAND no longer merges or splits a slice by its forecast LOC. The key still loads so an existing .devloops stays valid."),
});

const SizeConfig = z.strictObject({
  testDiscount: z.number().min(0).max(1).default(0.25).describe("Weight applied to test LOC when computing logicLoc = addedCode + deletionDiscount * removedCode + testDiscount * test."),
  deletionDiscount: z.number().min(0).max(1).default(0.25).describe("Weight applied to removed code lines when computing logicLoc (added lines weigh 1)."),
  absoluteHardLoc: z.number().int().positive().default(2000).describe("Whole-PR logic-LOC ceiling; an escalation (fresh head-pinned merge approval) above this, for any tier."),
  tiers: SizeTiersConfig.default({}).describe("Per-tier soft/waiver/slice thresholds and path patterns."),
  planningBand: SizePlanningBandConfig.default({}).describe("Planning-time size band (PLAN-SIZE-BAND): minLoc has no effect."),
});

const GatesConfig = z.strictObject({
  draft: DraftGateConfig.optional(),
  // Fail-closed PR size/tier budget (active by default); computation lives in
  // scripts/loop/check-size-budget.mjs.
  size: SizeConfig.optional(),
  // requireCi mirrors the draft gate: false ignores the CI verdict entirely at
  // this boundary, including a real failure (not merely "green optional").
  preApproval: DraftGateConfig.optional(),
  // Relaxed spike gate profile: a findings-doc deliverable, resolved
  // through the same layering/resolveGateConfig path as draft/preApproval.
  spike: GateConfig.optional(),
  // Fail-closed enforcement that a gate verdict was produced by the
  // fan-out/fan-in review sub-loop (executionMode === "fanout_fanin" plus a
  // durable findings-log ledger), not an inline single-agent run. Default
  // true (opt-out): a clean gate verdict requires fan-out/fan-in evidence
  // unless explicitly disabled. See skills/docs/gate-review-sub-loop-contract.md.
  requireFanoutEvidence: z.boolean().default(true),
  // Fail-closed enforcement that a fanout_fanin verdict carries recorded,
  // internally-consistent fan-out provenance (distinct reviewer count +
  // per-angle dispatch). RAISES THE BAR against one agent self-producing every
  // artifact but does NOT prove independence — provenance is self-reported and
  // forgeable (honest caveat in skills/docs/gate-review-sub-loop-contract.md).
  // Layered on top of requireFanoutEvidence. Default false (opt-in).
  requireFanoutProvenance: z.boolean().default(false),
  // Accepted but inert: setting it has no dispatch effect. The active
  // concurrency cap is gates.fanout.maxConcurrent (ADR 0048).
  maxFanoutReviewers: z.number().int().min(1).max(64).default(8).describe("SUPERSEDED by gates.fanout.maxConcurrent (#1601, ADR 0048): no longer governs fan-out dispatch — the conductor dispatches wave-by-wave at most gates.fanout.maxConcurrent (M) dispatch units per wave via scheduleFanoutWaves (the wave plan emitted by write-gate-context.mjs). Kept for back-compat; setting it has no dispatch effect."),
  // postFindingsComments: opt-in duplicate findings surface; the disposition
  // ledger is written regardless.
  postFindingsComments: z.boolean().default(false),
  // Explicit GLOBAL (not per-gate) lens catalog override for additive angle
  // selection; resolveAnglePool falls back to persona registry ∪
  // configured angles when absent.
  anglePool: z.array(z.string().trim().min(1)).optional(),
  // Fail-closed: a fanout_fanin gate's per-angle provenance may name only
  // angles in the gate's configured pool; foreign labels are rejected. Default
  // true (reject); false warns instead. See resolveRejectForeignAngles.
  rejectForeignAngles: z.boolean().default(true),
  // Grouped vs per-angle fan-out dispatch policy + static grouping table.
  // GLOBAL, not per-gate — see resolveFanoutGroups.
  fanout: FanoutConfig.superRefine(rejectInvalidFanoutGroupNames).superRefine(rejectInvalidFanoutSizeTiers).optional(),
  reviewDiff: ReviewDiffConfig.optional(),
  contextExpansion: ContextExpansionConfig.optional(),
  capFixMaxLines: z.number().int().nonnegative().optional(),
});

const AutonomyConfig = z.strictObject({
  // ponytail: stopAt kebab values ("draft-pr"/"pre-approval") vs camelCase gate
  // keys is DEFERRED — these are checkpoint/state-machine vocabulary shared far
  // beyond config (lifecycle-state, hook-decisions, the handoff-envelope
  // contract, ~20 more files); renaming here means renaming that shared
  // vocabulary, out of scope.
  stopAt: z.array(
    z.enum(["refinement", "draft-pr", "pre-approval", "merge"])
  ).describe("Checkpoints that require operator confirmation before the loop proceeds (default: [\"merge\"])."),
  // When true, merge is a fixed human-only action: the agent never runs
  // `gh pr merge`, resolveAutonomyStopAt always includes "merge", and any
  // per-run merge authorization is ignored (fails closed). See
  // resolveEffectiveMergeAuthorized.
  humanMergeOnly: z.boolean().describe("Merge stays a fixed human-only action: the agent never merges and any per-run merge authorization is ignored (fails closed).").optional(),
});

/**
 * Human-handoff config: at the pre-approval / merge-handoff boundary,
 * OFFER to assign the PR to a contributor reviewer/assignee. Opt-in (default
 * off). Pairs with autonomy.humanMergeOnly. `candidatesFrom` selects which
 * sources the resolver queries; `assignees` is a static highest-priority
 * candidate list. Absent/empty = disabled no-op.
 */
const ApprovalConfig = z.strictObject({
  enabled: z.boolean().default(false),
  candidatesFrom: z
    .array(z.enum(["codeowners", "recent-committers"]))
    .optional(),
  assignees: z.array(z.string().trim().min(1)).optional(),
});

const PriorityLabel = z.string().trim().min(1).optional();
const PrioritiesConfig = z.strictObject({ P0: PriorityLabel, P1: PriorityLabel, P2: PriorityLabel, P3: PriorityLabel });

/** Priority levels, highest first; a level's rank is its index (ARTIFACT-PRIORITY-LEVELS). */
export const PRIORITY_LEVELS = Object.freeze(["P0", "P1", "P2", "P3"]);

const DEFAULT_PRIORITIES = Object.freeze({ P0: "prio:0", P1: "prio:1", P2: "prio:2", P3: "prio:3" });

/**
 * Level-to-label map for a raw `.devloops` `priorities` value; the default levels when the key is absent.
 * A malformed value throws `CONFIG_ERROR`.
 */
export function resolvePriorities(value) {
  if (value === undefined) return DEFAULT_PRIORITIES;
  const parsed = PrioritiesConfig.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `${["priorities", ...i.path].join(".")}: ${i.message}`).join("; ");
  throw Object.assign(new Error(`invalid .devloops: ${issues}; fix the priorities key in .devloops`), { code: "CONFIG_ERROR" });
}

/** The level of a label (case-insensitive, like GitHub), or null; a label shared by two levels maps to the higher one. */
export function labelToLevel(label, priorities = DEFAULT_PRIORITIES) {
  if (!label) return null;
  const name = label.toLowerCase();
  return PRIORITY_LEVELS.find((level) => priorities[level]?.toLowerCase() === name) ?? null;
}

const WorkflowConfig = z.strictObject({
  asyncStartMode: z.enum(["required", "allowed"]).default("required").describe("Whether the async start contract is required or merely allowed."),
  // ponytail: workflow.asyncStartMode -> asyncStartRequired is DEFERRED — the
  // string is echoed verbatim into the persisted handoff-envelope contract
  // field (workflow-handoff-contract.test.mjs / inspect-run viewer), so
  // renaming it means renaming a shipped artifact contract. Out of scope.
  requireRetrospective: z.boolean().describe("Require the retrospective checkpoint to be discharged before the next merge. Startup reports pendingRetrospectives without blocking; merge-pr refuses while one is pending."),
  requireDraftFirst: z.boolean().describe("Open pull requests as drafts and promote via the draft gate."),
  devModeDefault: z.boolean().describe("Default new loops to dev mode."),
  labelAllowlist: z.array(z.string().trim().min(1)).describe("Label names that agent-run wrappers may add to an issue or create (edit-issue --add-label, create-issue --label, create-label --name). A value replaces the default list.").optional(),
  // Agent-level stall detection: a child with no turn progress for
  // thresholdMinutes and no pending request triggers a fresh-context recovery
  // dispatch. enabled:false restores the old wait behavior.
  stallDetection: z
    .strictObject({
      enabled: z.boolean().default(true).describe("Enable agent-level stall -> auto-fresh-dispatch."),
      thresholdMinutes: z.number().int().min(1).default(5).describe("No-turn-progress window in minutes before a child is treated as stalled."),
      laneThresholdMinutes: z.number().int().min(1).default(120).describe("No-activity window in minutes before `loop info` reports a lane stale (report only)."),
    })
    .optional(),
  // No default here and absent from BUILT_IN_DEFAULTS — unset means "keep
  // auto-detecting the default branch" (see resolveBaseBranch), never a static
  // "main". Bare branch name; consumers add the `origin/` remote-ref prefix
  // where one is needed (worktree creation) and pass the bare name where one
  // is not (gh/PR base).
  baseBranch: z.string().trim().min(1).describe("Repo-level base/integration branch override (bare name, e.g. \"main\" or \"spike/foo\"). When set, worktree creation and PR targeting use it instead of the auto-detected default branch. Unset = auto-detect (origin/HEAD, else main/master).").optional(),
});

const LocalImplementationConfig = z.strictObject({
  /** Opt into light mode for small scoped changes */
  lightMode: z.strictObject({
    enabled: z.boolean().describe("Opt small scoped changes into the lightweight dispatch path. Gate dispatch and --lightweight startup eligibility share one cap predicate (weighted logic LOC and non-doc file count); a change that touches the dev-loop config source always takes full fan-out (config_source_touch)."),
    maxFiles: z.number().int().min(1).describe("Light mode applies only when the change counts at most this many non-doc files (docs and scope-count exclusions are not counted)."),
    maxLines: z.number().int().min(1).describe("Light mode applies only when the change stays within this many weighted logic lines of code (docs, config, CI and asset lines count 0; test lines are discounted)."),
    // Composes with (does not replace) refinement.maxCopilotRounds — see
    // resolveEffectiveCopilotRoundCap.
    maxCopilotRounds: z.number().int().nonnegative().default(1).describe("Copilot round cap for light-dispatched PRs; composes as min(this, refinement.maxCopilotRounds)."),
    // Purely ADDITIVE on top of the hard-coded RISK_PATH_DENYLIST_DEFAULT floor
    // (resolveGateDispatchMode/touchesRiskPath) — this field can only ADD extra
    // risk-path globs for a repo, never remove/replace the shipped floor, so a
    // layer that sets its own lightMode block (as this repo's .devloops already
    // does for maxFiles/maxLines) can never silently drop the floor.
    riskPaths: z.array(z.string().trim().min(1)).describe("Repo-specific extra glob patterns that force full fan-out regardless of size, layered ON TOP of the shipped risk-path denylist floor (never replacing it).").optional(),
  }).optional(),
  /**
   * Opt into issue-less PR-first at ANY change scope. Decoupled from lightMode:
   * gate dispatch still resolves inline vs full_fanout from scope on its own.
   */
  issueless: z.boolean().describe("Opt into issue-less PR-first dispatch at any change scope; gate dispatch still resolves inline vs full fan-out from scope on its own.").optional(),
});

// GitHub Projects board identifier: exactly one of number/title. `ownerKey`
// names the config key in the refine failure message so each usage site gets
// an accurate message.
function boardRefConfig(ownerKey) {
  return z
    .strictObject({
      number: z.number().int().positive().describe("GitHub Projects board number.").optional(),
      title: z.string().trim().min(1).describe("GitHub Projects board title.").optional(),
    })
    .refine((v) => typeof v.number === "number" || typeof v.title === "string", {
      message: `${ownerKey} must set number or title`,
    });
}

/**
 * Logical board columns the queue status-column config recognizes. Mirrors
 * LOGICAL_COLUMN in loop/queue-board-sync.mjs; kept inline (a frozen 4-value
 * list) so this low-level config-schema module does not depend on
 * queue-board-sync, which pulls in the projects/GitHub-access modules through
 * its own imports. The two lists are pinned in lockstep by the schema test.
 */
const QueueLogicalColumn = z.enum(["next_up", "in_progress", "ready_for_review", "done"]);

/** Queue mode config */
const QueueConfig = z.strictObject({
  maxParallel: z.number().int().min(1).max(10).default(3).describe("Maximum queue items worked in parallel."),
  reDispatchMaxRetries: z.number().int().min(0).max(10).default(1).describe("Retries when re-dispatching a failed queue item."),
  ghMinIntervalMs: z.number().int().min(0).max(10000).default(500).describe("Minimum milliseconds between gh calls across the local dev-loops processes that share one main checkout (separate clones do not share pacing; a process outside a git checkout fails closed with GH_THROTTLE_UNAVAILABLE); 0 disables."),
  archiveOlderThanDays: z.number().int().positive().describe("Archive done board items older than this many days.").optional(),
  statusColumns: z
    .strictObject({
      next_up: z.string().trim().min(1).optional(),
      in_progress: z.string().trim().min(1).optional(),
      ready_for_review: z.string().trim().min(1).optional(),
      done: z.string().trim().min(1).optional(),
      on_hold: z.string().trim().min(1).describe("On hold column display name. No default: when set, an accepted coordinator hand-back that waits on the operator moves its card there.").optional(),
    })
    .describe("Logical-column -> board display-name overrides. Consumed by loadStateColumnMap (loop/queue-board-sync.mjs).")
    .optional(),
  stateColumnMap: z
    .record(z.string().trim().min(1), QueueLogicalColumn)
    .describe("Loop-state -> known logical column overrides. Consumed by loadStateColumnMap (loop/queue-board-sync.mjs).")
    .optional(),
});

/**
 * Tracker config (the tracker-agnostic seam). `provider` is a free-form
 * registry key (not a zod enum): an unknown provider fails closed at
 * `resolveTrackerAdapter` call time, not at parse time, so a consumer can
 * register an external provider post-1.0. No generic `fieldMappings` key: the
 * github provider's logical-column -> Status mapping IS the existing
 * `queue.statusColumns` (a second key would collide with it); a future external
 * provider defines its own mapping when implemented (YAGNI now).
 */
const TrackerConfig = z.strictObject({
  provider: z.string().trim().min(1).describe("Tracker provider registry key. Built-in: \"github\" (default).").optional(),
  plugin: z.string().trim().min(1).describe("Reserved: module specifier for an external tracker provider plugin (post-1.0, not implemented in this pass).").optional(),
  board: boardRefConfig("tracker.board").describe("Tracker board identifier.").optional(),
});

/**
 * Worktree lifecycle config: gitignored files/dirs provisioned into a
 * fresh worktree from the main checkout. Entries are repo-relative literal
 * paths or globs, each tagged copy or link. Empty/absent is a valid no-op.
 */
const WorktreeEntry = z.strictObject({
  path: z.string().trim().min(1).describe("Repo-relative path or glob."),
  mode: z.enum(["copy", "link"]).describe("copy = fs.cp into the worktree (isolated, mutable); link = absolute symlink to the main checkout (shared, read-only)."),
});

const WorktreeConfig = z.strictObject({
  entries: z.array(WorktreeEntry).optional().describe("Gitignored paths/globs provisioned into a fresh worktree."),
});

// Validate under the exact flags the runtime compile uses at the
// destructive-migration safety boundary (inspectMigrations), so a pattern valid
// bare but invalid under `u` is rejected at load time.
const iuRegex = (label) => z
  .string()
  .trim()
  .min(1)
  .refine((p) => {
    try {
      new RegExp(p, "iu");
      return true;
    } catch {
      return false;
    }
  }, `${label} must be a valid regex`);

const httpUrl = (label) => z
  .string()
  .trim()
  .url()
  .refine((u) => {
    try {
      const p = new URL(u).protocol;
      return p === "http:" || p === "https:";
    } catch {
      return false;
    }
  }, `${label} must be an http(s) URL`);

/**
 * Dev-DB migration sub-recipe for the ui-review run recipe. `statusCommand`
 * lists pending migrations; `applyCommand` applies them.
 *
 * Destructive detection is EXPLICIT and status-format-dependent: the
 * `destructivePattern` regex matches (case-insensitive, per line) against the
 * STATUS OUTPUT, not the migration files. The shipped default assumes
 * SQL-bearing status output; against non-SQL status output it matches nothing
 * and the guard is inert, so such a project MUST set a `destructivePattern`
 * matching its own status format (or make statusCommand emit the SQL/marker).
 */
const UiReviewMigrateConfig = z.strictObject({
  statusCommand: z.string().trim().min(1),
  applyCommand: z.string().trim().min(1),
  destructivePattern: iuRegex("destructivePattern").optional(),
});

/**
 * Per-project dev-DB row-teardown recipe (Stage 5), exactly one of two keys.
 * The drive stamps each mutating step with a drive-session id; `deleteCommand`
 * deletes exactly the rows the app tagged with that session (id in the
 * UI_REVIEW_DRIVE_SESSION env var; runs in the provisioned worktree, dev DB
 * only, on explicit confirmation). `withWorktree: true` declares that the review
 * database lives inside the provisioned worktree and goes with its removal.
 */
const UiReviewRowTeardownConfig = z.strictObject({
  deleteCommand: z.string().trim().min(1).optional(),
  withWorktree: z.literal(true).optional(),
}).refine((r) => (r.deleteCommand === undefined) !== (r.withWorktree === undefined), {
  message: "set exactly one of deleteCommand or withWorktree",
});

/**
 * Per-project boot recipe: a shell `command` that starts the branch's app and a
 * `readyUrl` an HTTP readiness probe polls until the app is up (never a fixed
 * sleep). No app is hard-coded — a project declares its own recipe. `cwd` is an
 * optional worktree-relative subdir to run in.
 */
const UiReviewRunConfig = z.strictObject({
  command: z.string().trim().min(1),
  readyUrl: httpUrl("readyUrl"),
  readyTimeoutMs: z.number().int().min(1).max(600000).default(60000),
  readyIntervalMs: z.number().int().min(1).max(60000).default(1000),
  cwd: z.string().trim().min(1).optional(),
  migrate: UiReviewMigrateConfig.optional(),
  rowTeardown: UiReviewRowTeardownConfig.optional(),
});

/**
 * Per-project dev-login recipe (Stage 2). The drive stage obtains a session for
 * the change's target role by driving this login form in the browser. Nothing
 * is hard-coded here — a project declares its own login URL, field selectors,
 * and the shared dev credential (never a real user secret; a dev-only password
 * or role). `successSelector` is what proves the session was established;
 * without it the drive stage cannot confirm auth and fails closed.
 */
const UiReviewLoginConfig = z.strictObject({
  loginUrl: httpUrl("loginUrl"),
  usernameSelector: z.string().trim().min(1).optional(),
  usernameValue: z.string().min(1).optional(),
  passwordSelector: z.string().trim().min(1).optional(),
  passwordValue: z.string().min(1).optional(),
  submitSelector: z.string().trim().min(1),
  successSelector: z.string().trim().min(1),
});

/** A config-declared interstitial (cookie consent etc.) dismissed ONCE per
 * browser context. */
const UiReviewInterstitialConfig = z.strictObject({
  selector: z.string().trim().min(1),
});

/** One driven step. The action set is deliberately small and maps 1:1 to a
 * Playwright page call in the harness — enough to render a page and exercise the
 * create/edit/reorder/upload/toggle interactions plus dispatch a real event. */
const UiReviewFlowStepConfig = z.strictObject({
  name: z.string().trim().min(1).optional(),
  action: z.enum(["goto", "click", "fill", "select", "upload", "dispatch"]),
  selector: z.string().trim().min(1).optional(),
  path: z.string().trim().min(1).optional(),
  value: z.string().optional(),
  event: z.string().trim().min(1).optional(),
  // A declared viewport resizes the page before the step and bakes into the
  // named-state slug, so distinct renders land in distinct reviewable dirs.
  viewport: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  interactionState: z.enum(["none", "focus", "hover", "error"]).optional(),
}).superRefine((step, ctx) => {
  // Every action but `goto` targets an element, so a missing selector is a
  // config error, not a runtime step-failure. (`goto` uses `path`/url.)
  if (step.action !== "goto" && (step.selector == null || step.selector.trim().length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["selector"], message: `step action "${step.action}" requires a selector` });
  }
  // Action-specific required fields. Rejecting these at parse time turns a silent
  // wrong drive into a clear config error: a missing `goto.path` would drive "/",
  // and a missing `upload.value` becomes setInputFiles(sel, "") which throws mid
  // walk as a step-failure rather than a config problem.
  if (step.action === "goto" && (step.path == null || step.path.trim().length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["path"], message: `step action "goto" requires a path` });
  }
  if (step.action === "upload" && (step.value == null || step.value.trim().length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: `step action "upload" requires a value (the file path to upload)` });
  }
});

/** An allowlisted changed flow. `pathPatterns` are plain substrings matched
 * against the PR's changed file paths to decide whether the flow is in scope
 * (the bounded changed-flow heuristic); a flow with none is always driven. */
const UiReviewFlowConfig = z.strictObject({
  name: z.string().trim().min(1),
  pathPatterns: z.array(z.string().trim().min(1)).optional(),
  steps: z.array(UiReviewFlowStepConfig).min(1),
});

/** Bounded drive caps (Stage 2). Every field is optional and clamped to a
 * ceiling at resolve time — a project may only tighten a cap, never loosen it. */
const UiReviewCapsConfig = z.strictObject({
  maxScreenshots: z.number().int().min(1).optional(),
  maxFlows: z.number().int().min(1).optional(),
  maxStepsPerFlow: z.number().int().min(1).optional(),
});

/** Light profile matrix (ADR 4190 grant): named states x viewports x optional locales, each state one `goto`. */
const UiReviewLightConfig = z.strictObject({
  states: z.array(z.strictObject({ name: z.string().trim().min(1), path: z.string().trim().min(1) })).min(1),
  viewports: z.array(z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() })).min(1),
  locales: z.array(z.string().trim().min(1)).min(1).optional(),
}).superRefine((light, ctx) => {
  // The capture directory keys on this slug (normalizeUiStateSegment in scripts/loop/ui-review-capture.mjs), so compare slugs, not raw names.
  const slug = (v) => v.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  let emptySlug = false;
  const dup = (items, key, field) => {
    const seen = new Set();
    items.forEach((item, i) => {
      const k = key(item);
      if (slug(k) === "") {
        emptySlug = true;
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: field === "states" ? [field, i, "name"] : [field, i], message: `${field} entry "${k}" needs at least one ASCII letter or digit` });
        return;
      }
      if (seen.has(slug(k)))ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field, i], message: `duplicate ${field} entry "${k}"` });
      seen.add(slug(k));
    });
  };
  dup(light.states, (s) => s.name, "states");
  dup(light.locales ?? [], (l) => l, "locales");
  if (emptySlug) return;
  // A state plus locale step name ("<state> <locale>") must not collide with another pair's.
  const steps = new Set();
  light.states.forEach((s, i) => (light.locales ?? [""]).forEach((l) => {
    const k = slug(`${s.name} ${l}`);
    if (steps.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["states", i], message: `state "${s.name}" and locale "${l}" write the same capture directory as another pair` });
    steps.add(k);
  }));
});

/**
 * UI-review route config: the generic, per-project provision+boot recipe (Stage
 * 1) plus the drive recipe (Stage 2: login, interstitials, changed-flow
 * allowlist, and an optional server-log path/pattern for tailing). Absent (the
 * default) means no recipe is declared — the corresponding stage stops with that
 * as a stated reason rather than guessing how to run or drive the app.
 */
const UiReviewConfig = z.strictObject({
  run: UiReviewRunConfig.optional(),
  login: UiReviewLoginConfig.optional(),
  interstitials: z.array(UiReviewInterstitialConfig).optional(),
  flows: z.array(UiReviewFlowConfig).optional(),
  caps: UiReviewCapsConfig.optional(),
  light: UiReviewLightConfig.optional(),
  // Filesystem path (worktree-relative or absolute) to the project's server log.
  // The drive stage tails it so a swallowed 500 the UI hid is still recorded.
  serverLogPath: z.string().trim().min(1).optional(),
  serverLogExceptionPattern: iuRegex("serverLogExceptionPattern").optional(),
});

// Default/ceiling bounds for a post-merge action's run/verify timing.
// The default keeps a config-declared action from hanging a harness hook
// forever when the author leaves timeoutMs unset; the ceiling caps how far a
// config CAN push it — a config can only tighten these, never loosen past the
// ceiling.
const POST_MERGE_ACTION_DEFAULT_TIMEOUT_MS = 120000;
const POST_MERGE_ACTION_TIMEOUT_CEILING_MS = 600000;
const POST_MERGE_VERIFY_DEFAULT_TIMEOUT_MS = 60000;
const POST_MERGE_VERIFY_TIMEOUT_CEILING_MS = 600000;
const POST_MERGE_VERIFY_DEFAULT_INTERVAL_MS = 2000;
const POST_MERGE_VERIFY_INTERVAL_CEILING_MS = 60000;

/**
 * One post-merge action (Stage: local consumer hook). `run` and `verify` are
 * executed VERBATIM as the operator wrote them — same trust level as
 * `uiReview.run.command` (this repo's own committed `.devloops`) — so callers
 * must never build these strings by interpolating untrusted runtime data
 * (PR titles, branch names, verify output) into them. `onlyIfChanged` is
 * matched as DATA (plain substrings against changed file paths), never
 * shelled out.
 */
const PostMergeActionConfig = z.strictObject({
  name: z.string().trim().min(1),
  run: z.string().trim().min(1),
  onlyIfChanged: z.array(z.string().trim().min(1)).optional(),
  verify: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(1).max(POST_MERGE_ACTION_TIMEOUT_CEILING_MS).default(POST_MERGE_ACTION_DEFAULT_TIMEOUT_MS),
  verifyTimeoutMs: z.number().int().min(1).max(POST_MERGE_VERIFY_TIMEOUT_CEILING_MS).default(POST_MERGE_VERIFY_DEFAULT_TIMEOUT_MS),
  verifyIntervalMs: z.number().int().min(1).max(POST_MERGE_VERIFY_INTERVAL_CEILING_MS).default(POST_MERGE_VERIFY_DEFAULT_INTERVAL_MS),
});

/**
 * `postMerge.actions`: consumer-declared local actions (sync checkout, restart
 * a local service, smoke check) run sequentially, in declared order, after the
 * dev-loop's merge succeeds. Mirrors `uiReview.run` as the config-shape,
 * validation, and command-execution precedent. Absent (the default) means no
 * action is declared — a repo without this family gets zero new hook commands.
 */
const PostMergeConfig = z.strictObject({
  actions: z.array(PostMergeActionConfig).optional(),
});

/**
 * `standingAuthorizations`: the block holds no key (ADR 3782). The former
 * `adrTripwireWaiver` key is a hard cut: a `.devloops` that still sets it fails
 * config load naming the key, and the recovery is to delete the key.
 */
const StandingAuthorizationsConfig = z.strictObject({});

/**
 * `trust`: extra comment authors trusted by the shared predicate. Read only from
 * the default branch's `.devloops` by scripts/github/_comment-trust-config.mjs.
 */
export const TrustConfig = z.strictObject({
  githubActionsBot: z.boolean().describe("Trust the exact github-actions[bot] comment author (default true); false turns the default bot trust off.").optional(),
  reviewers: z.array(z.string().regex(/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/, "a GitHub login (A-Z, a-z, 0-9, -; 1 to 39 characters) with an optional [bot] suffix")).describe("Exact, case-insensitive logins trusted as comment authors; a [bot] entry also requires type Bot.").optional(),
});

/** `decisions`: consumer settings for the ADR tripwire (ADR 4125). */
const DecisionsConfig = z.strictObject({
  triggerPaths: z.array(z.string().trim().min(1)).describe("Globs (* and **), repo-relative with no leading / or ./; use dir/** for a directory. A PR that changes a matching path needs a decision record or an adr-tripwire:allow line. Default: none. Only the .devloops family file is read; the key has no effect in .pi/dev-loop/defaults.*.").optional(),
});

/** Internal path whitelist for internal-only PR detection — flat array of regex strings */
const InternalPatternsConfig = z.array(z.string().trim().min(1)).min(1);

// Partial nested gate entries for file-level config (allows overriding only
// requireCi/required/angles without restating the whole gate object).
const FileGatesConfig = z.strictObject({
  // Each gate gets its own GateConfig.partial() instance rather than three
  // .describe() clones of one shared partial, so no underlying def is shared
  // and per-gate metadata renders unambiguously.
  draft: DraftGateConfig.partial().describe("Draft gate config (runs before a PR leaves draft).").optional(),
  preApproval: DraftGateConfig.partial().describe("Pre-approval gate config (final re-review before the merge handoff).").optional(),
  spike: GateConfig.partial().describe("Relaxed spike gate profile; applies only to spike-mode work.").optional(),
  size: SizeConfig.partial().describe("Fail-closed PR size/tier budget: testDiscount, deletionDiscount, absoluteHardLoc, and per-tier soft/waiver/slice thresholds + patterns.").optional(),
  requireFanoutEvidence: z.boolean().describe("Require fan-out/fan-in review evidence on gate verdicts; inline single-agent verdicts are rejected except under the strict light-mode exception (under-threshold scope, no gate:full label, recorded inline reason).").optional(),
  requireFanoutProvenance: z.boolean().describe("Additionally require recorded, internally-consistent fan-out provenance (distinct reviewer count + per-angle dispatch).").optional(),
  maxFanoutReviewers: z.number().int().min(1).max(64).describe("SUPERSEDED by gates.fanout.maxConcurrent (#1601, ADR 0048): no longer governs fan-out dispatch — the conductor dispatches wave-by-wave at most gates.fanout.maxConcurrent (M) dispatch units per wave via scheduleFanoutWaves (the wave plan emitted by write-gate-context.mjs). Kept for back-compat; setting it has no dispatch effect.").optional(),
  postFindingsComments: z.boolean().describe("Also post consolidated gate findings as a second marker-tagged PR comment, duplicating the verdict review's own findings (default false).").optional(),
  anglePool: z.array(z.string().trim().min(1)).describe("Explicit global lens catalog for additive angle selection (global, not per-gate).").optional(),
  rejectForeignAngles: z.boolean().describe("Reject fan-out provenance naming angles outside the gate's configured pool (default true).").optional(),
  fanout: FanoutConfig.partial().superRefine(rejectInvalidFanoutGroupNames).superRefine(rejectInvalidFanoutSizeTiers).describe("Grouped vs per-angle fan-out dispatch policy + static grouping table (global, not per-gate).").optional(),
  reviewDiff: ReviewDiffConfig.partial().describe("Reviewer-diff shaping (global, applies on every gate): excludeGlobs drops matching file blocks from the required filtered diff read.").optional(),
  contextExpansion: ContextExpansionConfig.partial().describe("Adaptive reviewer-context expansion caps (global, applies on every gate): maxFiles and maxBytes bound the importers, sibling functions and references (files outside the diff that still name a removed identifier) added per round.").optional(),
  capFixMaxLines: z.number().int().nonnegative().describe("Has no effect: the cap fix budget is deleted (GATE-EXEC-CAP-BRAKES). The key still loads so an existing .devloops stays valid.").optional(),
});

// ============================================================================
// Full schema — families are optional (BUILT_IN_DEFAULTS provides fallback)
// ============================================================================

/**
 * @typedef {z.infer<typeof DevLoopConfigSchema>} DevLoopConfig
 */

export const DevLoopConfigSchema = z.strictObject({
  version: z.literal(1),
  strategy: StrategyConfig.optional(),
  inputSource: InputSourceConfig.optional(),
  models: ModelsConfig.optional(),
  extraTools: ExtraToolsConfig.optional(),
  extraToolsGuidance: ExtraToolsGuidanceConfig.optional(),
  refinement: RefinementConfig.optional(),
  gates: GatesConfig.optional(),
  autonomy: AutonomyConfig.optional(),
  approval: ApprovalConfig.optional(),
  workflow: WorkflowConfig.optional(),
  localImplementation: LocalImplementationConfig.optional(),
  queue: QueueConfig.optional(),
  priorities: PrioritiesConfig.optional(),
  tracker: TrackerConfig.optional(),
  internalPathPatterns: InternalPatternsConfig.optional(),
  worktree: WorktreeConfig.optional(),
  uiReview: UiReviewConfig.optional(),
  postMerge: PostMergeConfig.optional(),
  standingAuthorizations: StandingAuthorizationsConfig.optional(),
  decisions: DecisionsConfig.optional(),
  trust: TrustConfig.optional(),
  classify: ClassifyConfig.optional(),
  validation: ValidationConfig.optional(),
  changelog: ChangelogConfig.optional(),
  ci: CiConfig.optional(),
}).superRefine(refineExtraToolsGuidanceKeys);

// ============================================================================
// Built-in defaults — frozen canonical single source of truth
// ============================================================================

/** Default `workflow.labelAllowlist` (docs/decisions/3796-label-allowlist.md). */
export const DEFAULT_LABEL_ALLOWLIST = Object.freeze([
  "prio:0", "prio:1", "prio:2", "prio:3", "gate:full", "bug", "enhancement", "documentation",
  "workflow", "v2-input", "deslag:superseded", "deslag:rescope", "refine:discuss",
  "rfc:draft", "rfc:proposed", "rfc:submitted", "rfc:approved",
]);

/** The effective label allowlist: the configured `workflow.labelAllowlist`, else the default. */
export function resolveLabelAllowlist(config) {
  return config?.workflow?.labelAllowlist ?? DEFAULT_LABEL_ALLOWLIST;
}

/** Load the effective label allowlist for a checkout; a config load error throws (CONFIG-LOAD-FAIL-CLOSED). */
export async function loadLabelAllowlist({ repoRoot }) {
  try {
    return resolveLabelAllowlist((await loadDevLoopConfigStrict({ repoRoot })).config);
  } catch (error) {
    if (error?.code !== "config_load_failed") throw error;
    error.recovery = "fix the .devloops errors named in the message";
    throw error;
  }
}

/**
 * Refuse a label outside `workflow.labelAllowlist`, before any `gh` call.
 * The thrown error carries a `recovery` text (RECOVERY-COMMAND-REQUIRED).
 */
export function assertLabelsAllowed(labels, allowlist) {
  // gh splits label arguments as CSV lists, so a comma or quote would smuggle extra labels past the check.
  const unsafe = labels.find((label) => /[",]/.test(label));
  if (unsafe !== undefined) {
    const error = new Error(`label "${unsafe}" is not allowed; label names with a comma or double quote are unsupported`);
    error.recovery = "pass one label per flag, without a comma or double quote in the name";
    throw error;
  }
  // GitHub matches label names case-insensitively.
  const allowed = new Set(allowlist.map((label) => label.toLowerCase()));
  const refused = labels.find((label) => !allowed.has(label.toLowerCase()));
  if (refused === undefined) return;
  const listText = allowlist.length === 0 ? "no labels are allowed" : `allowed labels: ${allowlist.join(", ")}`;
  const error = new Error(
    `label "${refused}" is not allowed; ${listText}; the allowlist is the workflow.labelAllowlist key in .devloops`,
  );
  error.recovery = `use an allowed label, or operator: add "${refused}" to workflow.labelAllowlist in .devloops (a configured list replaces the default; copy the default labels into it)`;
  throw error;
}

export const BUILT_IN_DEFAULTS = Object.freeze({
  version: 1,
  strategy: "local-first",
  inputSource: "tracker",
  models: Object.freeze({}),
  refinement: Object.freeze({ fanOut: 3, mode: "parallel", maxCopilotRounds: 5, lowSignal: Object.freeze({ enabled: false, roundThreshold: 3, maxComments: 2 }) }),
  gates: Object.freeze({}),
  autonomy: Object.freeze({ stopAt: Object.freeze(["merge"]), humanMergeOnly: false }),
  approval: Object.freeze({
    enabled: false,
    candidatesFrom: Object.freeze([]),
    assignees: Object.freeze([]),
  }),
  workflow: Object.freeze({
    asyncStartMode: "required",
    requireRetrospective: false,
    requireDraftFirst: false,
    devModeDefault: false,
    stallDetection: Object.freeze({ enabled: true, thresholdMinutes: 5, laneThresholdMinutes: 120 }),
    labelAllowlist: DEFAULT_LABEL_ALLOWLIST,
  }),
  localImplementation: Object.freeze({
    lightMode: Object.freeze({ enabled: false, maxFiles: 3, maxLines: 200, maxCopilotRounds: 1 }),
    issueless: false,
  }),
  queue: Object.freeze({
    maxParallel: 3,
    reDispatchMaxRetries: 1,
    ghMinIntervalMs: 500,
  }),
  tracker: Object.freeze({
    provider: "github",
    // tracker.board is intentionally absent from defaults — setting it is an
    // explicit operator opt-in for Projects-based queue ordering. The logical-column ->
    // Status mapping is queue.statusColumns (see TrackerConfig above), not a
    // tracker-owned default.
  }),
  internalPathPatterns: Object.freeze([
    "^scripts/",
    "^docs/",
    "^skills/docs/",
    "^\\.pi/",
    "^\\.github/",
    "^test/",
  ]),
  worktree: Object.freeze({ entries: Object.freeze([]) }),
});

// ============================================================================
// File-level validation schema — allows partial family objects
// ============================================================================

export const FileConfigSchema = z.strictObject({
  version: z.literal(1).describe("Config format version; always 1."),
  strategy: StrategyConfig.optional().describe("Work-intake strategy default."),
  inputSource: InputSourceConfig.optional().describe("Spec source for local-first work."),
  models: ModelsConfigBase.partial().superRefine(refineRoleTiers).describe("Model routing: conductor override, per-role overrides, tier aliases, and role→tier policy.").optional(),
  extraTools: ExtraToolsConfig.describe("Claude-only: role (developer, fixer, refiner) → MCP tool entries appended to that role's tools list by `dev-loops loop claude-launch` (session-scoped; Pi ignores it).").optional(),
  extraToolsGuidance: ExtraToolsGuidanceConfig.describe("Claude-only: `extraTools` entry → usage guidance appended to the prompt of each role that lists the entry, when that MCP server is detected for the session (Pi ignores it).").optional(),
  refinement: RefinementConfig.partial().describe("Refinement fan-out and Copilot review-round behavior.").optional(),
  gates: FileGatesConfig.describe("Gate review configuration: per-gate angle sets plus fan-out enforcement knobs.").optional(),
  autonomy: AutonomyConfig.partial().describe("How far the loop proceeds without operator confirmation.").optional(),
  approval: ApprovalConfig.partial().describe("Approval / merge-handoff behavior (human-handoff offer).").optional(),
  workflow: WorkflowConfig.partial().describe("Workflow posture: draft-first, retrospectives, dev mode, async start.").optional(),
  localImplementation: LocalImplementationConfig.partial().describe("Local implementation dispatch (light mode for small scoped changes).").optional(),
  queue: QueueConfig.partial().describe("Queue mode: parallelism, status columns, and Projects board opt-in.").optional(),
  priorities: PrioritiesConfig.describe("Priority level (P0 to P3) to GitHub label name. Absent: prio:0 to prio:3. A level left out has no label; an empty object disables priorities. Only the .devloops family file is read; the key has no effect in .pi/dev-loop/defaults.*.").optional(),
  tracker: TrackerConfig.partial().describe("Tracker seam config: provider (default \"github\") and board. The github provider's logical-column->Status mapping is the existing queue.statusColumns; a future external provider defines its own.").optional(),
  internalPathPatterns: InternalPatternsConfig.describe("Regex whitelist for internal-only PR detection.").optional(),
  worktree: WorktreeConfig.partial().describe("Worktree provisioning: gitignored files/dirs copied or symlinked into fresh worktrees.").optional(),
  uiReview: UiReviewConfig.partial().describe("UI-review route recipes: per-project run/boot, dev-login, driven flows, and caps.").optional(),
  postMerge: PostMergeConfig.partial().describe("Post-merge local hook actions (postMerge.actions): consumer-declared commands run sequentially, in order, after a merge succeeds — optionally scoped to changed-file substrings (onlyIfChanged) and polled for readiness (verify).").optional(),
  standingAuthorizations: StandingAuthorizationsConfig.describe("Operator-recorded standing human authorizations. The block holds no key; the former adrTripwireWaiver key is removed (delete it).").optional(),
  decisions: DecisionsConfig.describe("Decision-record settings read by the ADR tripwire.").optional(),
  trust: TrustConfig.describe("Extra trusted comment authors (githubActionsBot, reviewers), read only from the default branch's .devloops.").optional(),
  classify: ClassifyConfig.optional(),
  validation: ValidationConfig.optional(),
  changelog: ChangelogConfig.optional(),
  ci: CiConfig.optional(),
  // Unknown keys fail closed like any typo (strictObject).
});

// ============================================================================
// Built-in persona registry — fallback for gate-review angle → reviewer
// persona resolution. Only the persona name is defined here; prompts and
// per-angle model overrides live on the angle's own config entry (see
// resolveReviewerRole).
// ============================================================================

const BUILTIN_PERSONAS = Object.freeze(new Set([
  "scope", "coverage", "correctness", "docs", "deep", "dry", "kiss", "srp", "ocp", "lsp", "isp", "dip", "soc", "yagni",
  "contract-surface", "input-validation", "threat-model", "packaging-runtime", "state-concurrency", "renderer-security",
  "determinism", "acceptance-criteria", "deslop",
]));

const DEFAULT_REVIEWER_PERSONA = "default-reviewer";

// ============================================================================
// Role resolution
// ============================================================================

/**
 * @typedef {object} RoleResolutionResult
 * @property {string} persona - Agent persona name to use
 * @property {string|null} model - Effective model (null = use persona default)
 * @property {string|null} prompt - Focused review instruction for this angle (null when fallback)
 * @property {boolean} fallback - True when no specialized persona was found
 */

/**
 * Normalize one raw `gates.<gate>.angles[]` entry (string sugar or object,
 * possibly hand-built and never zod-validated — e.g. a test config object) to
 * `{ name, mandatory?, enabled?, persona?, prompt?, model?, tier?, scope?, categories?, kinds? }`.
 * Returns null for a malformed/empty entry so callers can filter it out. An
 * invalid `scope` (not one of GATE_ANGLE_SCOPES) is dropped rather than
 * kept verbatim — resolveGateAngleScope's fail-open default only ever needs
 * to handle an ABSENT field, never a foreign value.
 * @param {unknown} a
 * @returns {{name: string, mandatory?: boolean, enabled?: boolean, persona?: string, prompt?: string, model?: string, tier?: string, scope?: string, categories?: string[], kinds?: string[]}|null}
 */
function normalizeAngleEntry(a) {
  if (typeof a === "string") {
    const name = a.trim();
    return name.length > 0 ? { name } : null;
  }
  if (a && typeof a === "object" && !Array.isArray(a)) {
    const name = typeof a.name === "string" ? a.name.trim() : "";
    if (name.length === 0) return null;
    const entry = { name };
    if (a.mandatory === true) entry.mandatory = true;
    if (a.enabled === false) entry.enabled = false;
    if (typeof a.persona === "string" && a.persona.trim().length > 0) entry.persona = a.persona.trim();
    if (typeof a.prompt === "string" && a.prompt.length > 0) entry.prompt = a.prompt;
    if (typeof a.model === "string" && a.model.trim().length > 0) entry.model = a.model.trim();
    if (typeof a.tier === "string" && a.tier.trim().length > 0) entry.tier = a.tier.trim();
    if (a.readsPrBody === true) entry.readsPrBody = true;
    if (typeof a.scope === "string" && GATE_ANGLE_SCOPES.includes(a.scope.trim())) entry.scope = a.scope.trim();
    // Category/file-kind bindings for consumer angles. Enum membership is
    // enforced by the schema; this hand-built path only keeps non-empty string
    // entries (bad names simply never match at resolve time).
    const cats = Array.isArray(a.categories)
      ? a.categories.filter((c) => typeof c === "string" && c.trim().length > 0).map((c) => c.trim())
      : [];
    if (cats.length > 0) entry.categories = cats;
    const kinds = Array.isArray(a.kinds)
      ? a.kinds.filter((k) => typeof k === "string" && k.trim().length > 0).map((k) => k.trim())
      : [];
    if (kinds.length > 0) entry.kinds = kinds;
    const checklist = Array.isArray(a["developer-checklist"]) ? a["developer-checklist"].filter((l) => typeof l === "string" && l.length > 0) : [];
    if (checklist.length > 0) entry["developer-checklist"] = checklist;
    return entry;
  }
  return null;
}

/**
 * Normalize a raw `gates.<gate>.angles` array into full entry objects,
 * dropping malformed entries.
 * @param {unknown} raw
 * @returns {Array<{name: string, mandatory?: boolean, enabled?: boolean, persona?: string, prompt?: string, model?: string, tier?: string, scope?: string, categories?: string[], kinds?: string[]}>}
 */
function normalizeAngleEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const a of raw) {
    const entry = normalizeAngleEntry(a);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * Find a named angle's configured entry, searching this config's own gates in
 * a fixed priority order (draft, preApproval, spike), with `preferGate` searched first when given, and returning the first match. An ENABLED entry in any gate wins: returning a bare `enabled:false`
 * placeholder first would shadow another gate's real override of the same
 * angle name. When no gate enables the name, the first DISABLED entry is the
 * fallback, so an angle the SECURITY_SENSITIVE_SEAM override adds past
 * `enabled: false` (threat-model) still resolves its persona and prompt. No
 * entry in any gate returns null.
 * @param {DevLoopConfig} config
 * @param {string} name
 * @param {string} [preferGate] config gate key searched first, so a gate-scoped caller sees its own gate's entry
 * @returns {{name: string, mandatory?: boolean, enabled?: boolean, persona?: string, prompt?: string, model?: string, tier?: string, scope?: string, categories?: string[], kinds?: string[], readsPrBody?: boolean}|null}
 */
export function findAngleEntry(config, name, preferGate) {
  let disabled = null;
  for (const gate of preferGate ? [preferGate, ...GATE_KEYS.filter((g) => g !== preferGate)] : GATE_KEYS) {
    const entries = normalizeAngleEntries(config?.gates?.[gate]?.angles);
    for (const e of entries) {
      if (e.name !== name) continue;
      if (e.enabled !== false) return e;
      disabled ??= e;
    }
  }
  return disabled;
}

/**
 * Resolve a gate angle's declared surface scope: see GATE_ANGLE_SCOPES.
 * Looks up the entry within the ONE named gate (scope is meaningful only for
 * that gate's briefing pass). Fails open to "full" for a missing/disabled entry
 * or an unknown/malformed `scope` — a narrow scope is an opt-in cost saving,
 * never a silently-enforced information cut.
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"|"spike"} gate
 * @param {string} name
 * @returns {"full"|"changed-files"|"docs-only"}
 */
export function resolveGateAngleScope(config, gate, name) {
  const entries = normalizeAngleEntries(config?.gates?.[gate]?.angles);
  const found = entries.find((e) => e.name === name && e.enabled !== false);
  return found?.scope ?? "full";
}

/**
 * Resolve a tier alias to its per-harness concrete model, or `null`
 * (`inherit`/unmapped/absent → no override). Deep-merges the alias mapping so
 * a partial config override (e.g. `{ pi: "..." }`) preserves the untouched
 * built-in harness key rather than erasing the whole `{claude,pi}` mapping.
 * @param {DevLoopConfig} config
 * @param {string|undefined} tierAlias
 * @param {"claude"|"pi"} harness
 * @returns {string|null}
 */
function resolveTierMapping(config, tierAlias, harness) {
  if (!tierAlias || tierAlias === "inherit") return null;
  const builtinMapping = BUILTIN_TIERS[tierAlias];
  const configMapping = config?.models?.tiers?.[tierAlias];
  if (!builtinMapping && !configMapping) return null;
  const mapping = { ...builtinMapping, ...configMapping };
  const model = mapping[harness];
  return trimmedOrNull(model);
}

// The gate rendering of an angle's `developer-checklist`: the developer brief renders the same entry (issue 3396 ac:4).
const withChecklist = (prompt, checklist) => {
  if (!checklist?.length) return prompt;
  const block = `Checklist (the developer applies the same lines while writing):\n${checklist.map((line) => `- ${line}`).join("\n")}`;
  return typeof prompt === "string" ? `${prompt}\n\n${block}` : block;
};

/**
 * Resolve a gate angle name to a reviewer persona and model. Resolution:
 * the angle's own configured entry (findAngleEntry), else BUILTIN_PERSONAS,
 * applying any entry `model` override; an unknown angle falls back to the
 * default reviewer (still honoring a `model` override).
 * @param {object} config - DevLoopConfig (or a partial with gates)
 * @param {string|null|undefined} angle - Gate angle / lens name
 * @returns {RoleResolutionResult}
 */
export function resolveReviewerRole(config, angle) {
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
 * @param {DevLoopConfig} config
 * Codex roles select harness-scoped settings; Codex angles still inherit.
 *
 * @param {{ role: string, harness: "claude"|"pi"|"codex", kind?: "role"|"angle", gate?: string }} params
 * @returns {string|null}
 */
export function resolveRoleModel(config, { role, harness, kind, gate } = {}) {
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
  const roleTiers = { ...BUILTIN_ROLE_TIERS, ...(config?.models?.roleTiers ?? {}) };
  let tierAlias = roleTiers[role];
  if (tierAlias === undefined) {
    // Not a named role — treat as a gate angle and inherit its review
    // persona's tier (critical angles resolve high via the `review` persona).
    const { persona } = resolveReviewerRole(config, role);
    tierAlias = roleTiers[persona];
  }
  return resolveTierMapping(config, tierAlias, harness);
}

// ============================================================================
// Error types
// ============================================================================

/**
 * @typedef {object} ConfigLoadError
 * @property {string} path - Human-readable file path or layer name
 * @property {string} message - Error description
 * @property {"extensionDefaults"|"defaults"|"devloops"|"merged"} layer - Which config layer failed
 * @property {string[]} [unknownKeys] - Dotted paths of keys the running schema does not recognize
 * @property {true} [unknownKeysOnly] - Set when every schema issue of the layer is an unrecognized key
 */

const OWN_PACKAGE_JSON = new URL("../../package.json", import.meta.url);

function readPackageVersion(url) {
  try {
    const version = JSON.parse(readFileSync(url, "utf8")).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/** Version of the running dev-loops (this package ships in lockstep with it). */
const RUNNING_VERSION = readPackageVersion(OWN_PACKAGE_JSON);

/** Version of the dev-loops source checkout at `repoRoot`, or null when it is not one. */
function readCheckoutVersion(repoRoot) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    return pkg.name === "dev-loops" && typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** True when the running package resolves (through symlinks) inside `repoRoot`. */
function runningInsideCheckout(repoRoot) {
  try {
    const rel = path.relative(realpathSync(repoRoot), realpathSync(fileURLToPath(OWN_PACKAGE_JSON)));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

// Keys an earlier release accepted and a later release renamed. The loader
// stays strict; this only adds a migration hint to the error text.
const RAW_ANGLE_KEY = /(^|\.)(mandatoryAngles|excludeAngles)$/;
const RAW_ANGLE_HINT = "Migrate raw gates.<gate>.mandatoryAngles/excludeAngles to the canonical angle-entry shape (gates.<gate>.angles with { name, mandatory: true } / { name, enabled: false }).";

const RENAMED_KEYS = Object.freeze({
  "queue.board": { to: "tracker.board", release: "1.0.0" },
});

// Keys a later release removed. Converged-once is the only convergence rule.
const REMOVED_KEYS = Object.freeze({
  "refinement.requireCopilotConvergenceAtLatestHead": "converged-once is the only rule",
});

function unknownKeyGuidance(unknownKeys, repoRoot) {
  const checkoutVersion = readCheckoutVersion(repoRoot);
  const running = RUNNING_VERSION ?? "(unknown version)";
  const parts = [`Unknown key(s) ${unknownKeys.join(", ")} are not recognized by the running dev-loops ${running}.`];
  // A renamed key is an older key, so a newer dev-loops would not help.
  // A removed raw angle key is also older, so it gets the migration hint instead.
  const rawKeys = unknownKeys.filter((key) => RAW_ANGLE_KEY.test(key));
  const unrenamed = unknownKeys.filter((key) => !Object.hasOwn(RENAMED_KEYS, key) && !Object.hasOwn(REMOVED_KEYS, key) && !RAW_ANGLE_KEY.test(key));
  if (unrenamed.length > 0) parts.push(`${unrenamed.join(", ")} need a newer dev-loops than ${running}.`);
  if (checkoutVersion) {
    // Running from inside the checkout: a runner switch would not help.
    const advice = runningInsideCheckout(repoRoot) ? "" : "; run the checkout's cli/index.mjs";
    parts.push(`This dev-loops checkout is ${checkoutVersion}${advice}.`);
  }
  for (const key of unknownKeys) {
    const renamed = Object.hasOwn(RENAMED_KEYS, key) ? RENAMED_KEYS[key] : null;
    if (renamed) parts.push(`${key} was renamed to ${renamed.to} in dev-loops ${renamed.release}; move the value to ${renamed.to}.`);
  }
  for (const key of unknownKeys) {
    if (Object.hasOwn(REMOVED_KEYS, key)) parts.push(`${key} was removed; delete it, because ${REMOVED_KEYS[key]}.`);
  }
  if (rawKeys.length > 0) parts.push(`${rawKeys.join(", ")} use a removed shape. ${RAW_ANGLE_HINT}`);
  return parts.join(" ");
}

/**
 * Shared fail-closed outcome for a config load. Returns null for a clean load.
 * @param {{ errors?: ConfigLoadError[], checkoutVersion?: string|null }|null|undefined} loadResult
 * @returns {null|{ reason: "config_load_failed", errors: string[], unknownKeys: string[], runningVersion: string|null, checkoutVersion: string|null }}
 */
export function configLoadFailure(loadResult) {
  const errors = loadResult?.errors ?? [];
  if (errors.length === 0) return null;
  return {
    reason: "config_load_failed",
    errors: errors.map((e) => e?.message ?? String(e)),
    unknownKeys: errors.flatMap((e) => e?.unknownKeys ?? []),
    runningVersion: RUNNING_VERSION,
    checkoutVersion: loadResult.checkoutVersion ?? null,
  };
}

export class ConfigLoadFailedError extends Error {
  constructor(configError) {
    super(`config_load_failed: invalid dev-loops config: ${configError.errors.join("; ")} (CONFIG-LOAD-FAIL-CLOSED)`);
    this.name = "ConfigLoadFailedError";
    this.code = "config_load_failed";
    this.configError = configError;
  }
}

/** Returns `loadResult` when it is clean, else throws {@link ConfigLoadFailedError}. */
export function assertConfigLoaded(loadResult) {
  const failure = configLoadFailure(loadResult);
  if (failure) throw new ConfigLoadFailedError(failure);
  return loadResult;
}

/** `loadDevLoopConfig` that throws {@link ConfigLoadFailedError} on any config error. */
export async function loadDevLoopConfigStrict(options = {}) {
  return assertConfigLoaded(await loadDevLoopConfig(options));
}

// ============================================================================
// Helpers

/**
 * Resolve the base path (without extension) for extension-packaged defaults.
 * In normal use the file lives next to config.mjs inside the installed package.
 * Tests can override this via `options.extensionDefaultsBasePath`.
 * @param {{ extensionDefaultsBasePath?: string }} [options]
 * @returns {string}
 */
function resolveExtensionDefaultsPath(options = {}) {
  if (options.extensionDefaultsBasePath) return options.extensionDefaultsBasePath;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(moduleDir, "extension-defaults");
}

// ============================================================================

/** True for a non-null, non-array plain object. */
function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Merge two config objects. Keys in `source` override keys in `target`.
 * Family objects merge at one level, except `gates`, which merges one extra
 * nested gate-object level so settings can override `draft.requireCi` without
 * restating the shipped draft angles (see {@link mergeGatesFamily}).
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} source
 * @returns {Record<string, unknown>}
 */
function mergeConfigLayers(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (key !== "version" && isPlainObject(source[key]) && isPlainObject(result[key])) {
      result[key] = key === "gates"
        ? mergeGatesFamily(result[key], source[key])
        : { ...(result[key] || {}), ...(source[key] || {}) };
      if (key === "models" && (target.models?.harnesses || source.models.harnesses)) {
        const lower = target.models?.harnesses?.codex ?? {};
        const upper = source.models.harnesses?.codex ?? {};
        const codex = { ...lower, ...upper };
        if (lower.conductor || upper.conductor) codex.conductor = { ...lower.conductor, ...upper.conductor };
        for (const map of ["roles", "tiers"]) {
          if (!lower[map] && !upper[map]) continue;
          codex[map] = { ...lower[map], ...upper[map] };
          for (const name of Object.keys(upper[map] ?? {})) codex[map][name] = { ...lower[map]?.[name], ...upper[map][name] };
        }
        result.models.harnesses = { codex };
      }
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

/** Merge the `gates` family: draft/preApproval/spike get the gate-object merge
 * ({@link mergeGateObject}, angle-array-by-name aware); every other `gates.*`
 * key (`anglePool`, `requireFanoutEvidence`, ...) merges shallowly as before. */
function mergeGatesFamily(target, source) {
  const result = { ...(target || {}) };
  for (const key of Object.keys(source || {})) {
    if (GATE_KEYS.includes(key) && isPlainObject(source[key]) && isPlainObject(result[key])) {
      result[key] = mergeGateObject(result[key], source[key]);
    } else if (isPlainObject(source[key]) && isPlainObject(result[key])) {
      result[key] = { ...(result[key] || {}), ...(source[key] || {}) };
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

/**
 * Merge one gate object (draft/preApproval/spike) across config layers.
 * `angles` merges BY NAME: a later layer can add a new angle, or override
 * an existing angle's flags (including `enabled: false` to drop it), without
 * restating the whole array. `dynamic` merges shallowly (its two booleans).
 * Every other key (`required`, `requireCi`, `blockCleanOnFindingSeverities`)
 * is replaced wholesale, same as any scalar/array config value.
 */
function mergeGateObject(target, source) {
  const result = { ...(target || {}) };
  for (const key of Object.keys(source || {})) {
    if (key === "angles") {
      result.angles = mergeAngleArrays(result.angles, source.angles);
    } else if (key === "dynamic" && isPlainObject(source.dynamic) && isPlainObject(result.dynamic)) {
      result.dynamic = { ...(result.dynamic || {}), ...(source.dynamic || {}) };
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

/**
 * Merge two `gates.<gate>.angles` arrays BY `name`: entries in `target`
 * keep their position; a `source` entry with a name already in `target`
 * overrides that entry's fields (shallow — e.g. `{ enabled: false }` drops it
 * without touching its `persona`/`prompt`); a `source` entry with a new name
 * is appended. This is what lets a later config layer add or disable a single
 * angle without restating the whole upstream list.
 * @param {unknown} targetRaw
 * @param {unknown} sourceRaw
 * @returns {Array<{name: string}>}
 */
function mergeAngleArrays(targetRaw, sourceRaw) {
  const targetEntries = normalizeAngleEntries(targetRaw);
  const sourceEntries = normalizeAngleEntries(sourceRaw);
  if (targetEntries.length === 0) return sourceEntries;
  const byName = new Map(targetEntries.map((e) => [e.name, e]));
  for (const entry of sourceEntries) {
    const existing = byName.get(entry.name);
    byName.set(entry.name, existing ? { ...existing, ...entry } : entry);
  }
  return [...byName.values()];
}

/**
 * Parse already-read config text (YAML or JSON, keyed off `filePath`'s
 * extension) into a plain object. Shared by the on-disk loader and callers
 * that have the raw text from somewhere other than this checkout's disk
 * (e.g. `loadDevLoopConfig`'s `devloopsOverride`, which reads a PR head
 * commit's `.devloops` via git), so both use the exact same parsing rules.
 * @param {string} raw
 * @param {string} filePath - used only for its extension and in error messages
 * @returns {Record<string, unknown>}
 */
function parseConfigContent(raw, filePath) {
  if (raw.trim() === "") {
    throw configError("Config file is empty", "EMPTY_FILE", filePath);
  }

  const hasExt = filePath.endsWith(".yaml") || filePath.endsWith(".yml") || filePath.endsWith(".json");
  const isYaml = filePath.endsWith(".yaml") || filePath.endsWith(".yml");
  let parsed;
  if (hasExt) {
    try {
      parsed = isYaml ? parseYaml(raw) : JSON.parse(raw);
    } catch (err) {
      const format = isYaml ? "YAML" : "JSON";
      throw configError(`Invalid ${format} in config file: ${err.message}`, `INVALID_${format.toUpperCase()}`, filePath);
    }
  } else {
    // Bare file (no recognized extension) — try YAML first, fallback JSON
    try {
      parsed = parseYaml(raw);
    } catch {
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw configError(`Invalid config file (tried YAML and JSON): ${err.message}`, "INVALID_BARE_FILE", filePath);
      }
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError("Config file must be an object", "NOT_AN_OBJECT", filePath);
  }

  return parsed;
}

/**
 * Remove dotted key paths from a config file's content. Returns JSON, which is
 * valid YAML, so a bare `.devloops` stays loadable.
 * @param {string} raw
 * @param {string} filePath - used only for its extension and in error messages
 * @param {string[]} keyPaths
 * @returns {string}
 */
export function stripConfigKeyPaths(raw, filePath, keyPaths) {
  // Deep clone to break YAML alias sharing: deleting through one alias must not delete the aliased setting.
  const data = JSON.parse(JSON.stringify(parseConfigContent(raw, filePath)));
  for (const keyPath of keyPaths) {
    const parts = keyPath.split(".");
    const last = parts.pop();
    let node = data;
    // Own-property guard: a `__proto__` path step must never reach Object.prototype.
    for (const part of parts) {
      if (node === null || typeof node !== "object" || !Object.hasOwn(node, part)) { node = null; break; }
      node = node[part];
    }
    if (node !== null && typeof node === "object" && Object.hasOwn(node, last)) delete node[last];
  }
  return JSON.stringify(data);
}

/**
 * Find a config file by trying one or more base names in order.
 * Each base name prefers YAML (.yaml, then .yml) before JSON.
 * @param {string|string[]} basePaths - Path(s) without extension (e.g. .../defaults)
 * @returns {Promise<{ path: string, data: object|null }>}
 */
async function findConfigFile(basePaths) {
  const candidates = Array.isArray(basePaths) ? basePaths : [basePaths];
  const read = async (filePath) => {
    try {
      return await readFile(filePath, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw configError(`Cannot read config file: ${err.message}`, err.code, filePath);
    }
  };

  for (const basePath of candidates) {
    const found = await selectConfigSource(basePath, read);
    if (found) return { path: found.path, data: parseConfigContent(found.raw, found.path) };
  }

  return { path: candidates[0] + ".yaml", data: null };
}

/**
 * The single source-selection rule for a config base name: the bare file wins
 * when it parses to a plain object; otherwise (blank, unparseable, non-object,
 * unreadable, absent) fall through to the first existing `.yaml`, `.yml`,
 * `.json` variant, which is final (its parse error is the caller's to report).
 * With no variant, an unusable bare file is returned (a read error is thrown) so
 * the caller surfaces its own error. Shared by {@link findConfigFile} and
 * callers that read the same files from elsewhere, such as a git ref.
 * @param {string} basePath
 * @param {(filePath: string) => Promise<string|null>} read - resolves `null` when the file is absent
 * @returns {Promise<{ path: string, raw: string }|null>}
 */
export async function selectConfigSource(basePath, read) {
  let bareRaw = null;
  let bareError = null;
  try {
    bareRaw = await read(basePath);
    if (bareRaw !== null) parseConfigContent(bareRaw, basePath);
  } catch (err) {
    bareError = err;
  }
  if (bareRaw !== null && !bareError) return { path: basePath, raw: bareRaw };

  for (const ext of [".yaml", ".yml", ".json"]) {
    const raw = await read(basePath + ext);
    if (raw !== null) return { path: basePath + ext, raw };
  }

  if (bareError) {
    if (bareRaw !== null) return { path: basePath, raw: bareRaw };
    throw bareError;
  }
  return null;
}

/**
 * @param {string} message
 * @param {string} code
 * @param {string} filePath
 * @returns {Error & { code: string, path: string }}
 */
function configError(message, code, filePath) {
  return Object.assign(new Error(message), { code, path: filePath });
}

/**
 * Try to load and merge one config layer (extensionDefaults, defaults, or
 * devloops).
 * @param {Record<string, unknown>} merged - Current merged config
 * @param {string|string[]} basePaths - Config file base path(s) without extension
 * @param {"extensionDefaults"|"defaults"|"devloops"} layer - Layer name
 * @param {string[]} warnings
 * @param {ConfigLoadError[]} errors
 * @param {{ warnOnMissing?: boolean, repoRoot?: string }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
async function applyLayer(merged, basePaths, layer, warnings, errors, options = {}) {
  let filePath, data = null;
  try {
    const found = await findConfigFile(basePaths);
    filePath = found.path;
    data = found.data;
  } catch (err) {
    const preferredBasePath = Array.isArray(basePaths) ? basePaths[0] : basePaths;
    const errorPath = err.path ?? preferredBasePath + ".yaml";
    errors.push({
      path: errorPath,
      message: `${path.basename(errorPath)}: ${err.message}`,
      layer,
    });
    return merged;
  }

  if (data === null) {
    if (options.warnOnMissing) {
      warnings.push(`${layer} config not found (tried .yaml, .yml, and .json), falling back to previously merged defaults`);
    }
    return merged;
  }

  return applyParsedLayer(merged, filePath, data, layer, warnings, errors, options.repoRoot);
}

/**
 * Validate + merge one already-parsed config layer's data into `merged`.
 * Split out of {@link applyLayer} so `loadDevLoopConfig`'s `devloopsOverride`
 * (a PR head commit's `.devloops`, read via git rather than this checkout's
 * disk) goes through the exact same deprecation normalization, schema
 * validation, and merge rules as every disk-sourced layer.
 * @param {Record<string, unknown>} merged
 * @param {string} filePath - source path/label, used in warnings/errors only
 * @param {Record<string, unknown>} data - already-parsed layer content
 * @param {"extensionDefaults"|"defaults"|"devloops"} layer
 * @param {string[]} warnings
 * @param {ConfigLoadError[]} errors
 * @param {string} [repoRoot] - names a source-checkout version in unknown-key errors
 * @returns {Record<string, unknown>}
 */
function applyParsedLayer(merged, filePath, data, layer, warnings, errors, repoRoot) {
  // Deprecated `strategy: "github-first"` alias: normalized to
  // "tracker-first" BEFORE this layer's FileConfigSchema validation (the enum
  // only accepts the canonical value, else the whole layer drops as invalid).
  if (data.strategy === "github-first") {
    warnings.push(
      `strategy: "github-first" is a deprecated alias for "tracker-first" (issue #1408). ` +
      `Update ${path.basename(filePath)} to use "tracker-first"; the alias will be removed in a future version.`
    );
    data = { ...data, strategy: "tracker-first" };
  }

  // gates.primeSharedPrefix is not a knob: cache priming is an optional,
  // non-semantic execution optimization. The schema is strictObject, so strip
  // this stale key before validation (with a deprecation
  // warning) rather than let it drop the whole gates layer.
  if (data?.gates && Object.prototype.hasOwnProperty.call(data.gates, "primeSharedPrefix")) {
    warnings.push(
      `gates.primeSharedPrefix is removed (#1462): cache priming is an optional, non-semantic execution optimization, no longer configurable via this key. ` +
      `Remove it from ${path.basename(filePath)}; the key is ignored.`
    );
    const { primeSharedPrefix: _removed, ...gatesRest } = data.gates;
    data = { ...data, gates: gatesRest };
  }

  // queue.maxAutoFiledIssues is no longer a config key: strip a stale value with a warning.
  if (data?.queue && Object.prototype.hasOwnProperty.call(data.queue, "maxAutoFiledIssues")) {
    warnings.push(
      `queue.maxAutoFiledIssues is removed (#3479): the queue no longer auto-files issues. ` +
      `Remove it from ${path.basename(filePath)}; the key is ignored.`
    );
    const { maxAutoFiledIssues: _removedCap, ...queueRest } = data.queue;
    data = { ...data, queue: queueRest };
  }

  // `changelog` is read only from the `.devloops` family layer (a HEAD-pinned
  // input under requireHeadInputs); a defaults-layer value is ignored.
  if (layer !== "devloops" && data?.changelog !== undefined) {
    const { changelog: _ignored, ...rest } = data;
    data = rest;
  }

  // Validate the file's structure before merging: a schema violation ANYWHERE
  // in this layer drops the WHOLE layer (errors populated, `merged` returned
  // unchanged) rather than merging the file's other valid keys. errors[].message
  // names the offending path/field so the failure is actionable.
  // Alias references can point into later layers; shape and retired keys remain strict here.
  const validation = FileConfigSchema.extend({ models: ModelsConfigBase.partial()
    .superRefine((models, ctx) => refineRoleTiers(models, ctx, { aliases: false })).optional() }).safeParse(data);
  if (!validation.success) {
    // Surface a visible WARNING (not just the structured error) so the
    // whole-layer drop is never silent: many consumers never read
    // `errors`, so a schema-rejected layer would vanish without a trace.
    const unrecognizedPaths = (i) => (i.code === "unrecognized_keys" && Array.isArray(i.keys)
      ? i.keys.map((k) => (i.path.length ? `${i.path.join(".")}.${k}` : k))
      : []);
    const unknownKeys = validation.error.issues.flatMap(unrecognizedPaths);
    const offendingKeys = validation.error.issues
      .flatMap((i) => {
        const unrecognized = unrecognizedPaths(i);
        if (unrecognized.length) return unrecognized;
        return i.path.length ? [i.path.join(".")] : [];
      });
    // Only append the raw-key migration hint when the offending keys actually
    // include the raw mandatoryAngles/excludeAngles names, so an unrelated
    // failure does not get misleading guidance.
    const migrationHint = unknownKeys.some((k) => RAW_ANGLE_KEY.test(k))
      ? ` ${RAW_ANGLE_HINT}`
      : ` Fix or remove the offending key(s) to restore this config layer.`;
    warnings.push(
      `${path.basename(filePath)}: config layer rejected by schema — the whole layer was dropped, so this layer's overrides are not applied (previously merged layers remain in effect). ` +
      `Offending key(s): ${offendingKeys.length ? offendingKeys.join(", ") : "(unknown)"}.` +
      migrationHint
    );
    const guidance = unknownKeys.length ? ` ${unknownKeyGuidance(unknownKeys, repoRoot)}` : "";
    errors.push({
      path: filePath,
      message: `${path.basename(filePath)}: Schema validation failed: ${validation.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}.${guidance}`,
      layer,
      ...(unknownKeys.length ? { unknownKeys } : {}),
      ...(validation.error.issues.every((i) => i.code === "unrecognized_keys") ? { unknownKeysOnly: true } : {}),
    });
    return merged;
  }

  // Merge Codex map identities after schema trimming, without normalizing legacy families.
  const codex = data.models?.harnesses?.codex;
  if (codex) {
    const normalized = { ...codex };
    for (const map of ["roles", "tiers"]) {
      if (codex[map]) normalized[map] = validation.data.models.harnesses.codex[map];
    }
    data = { ...data, models: { ...data.models, harnesses: { codex: normalized } } };
  }
  return mergeConfigLayers(merged, data);
}

// ============================================================================
// Loader
// ============================================================================

/**
 * @typedef {object} LoadResult
 * @property {DevLoopConfig} config
 * @property {string[]} warnings
 * @property {ConfigLoadError[]} errors
 * @property {string|null} checkoutVersion - version of the dev-loops source checkout at repoRoot, or null
 */

/**
 * @typedef {object} LoadOptions
 * @property {string} [repoRoot] - Path to repository root (default: process.cwd())
 * @property {string} [extensionDefaultsBasePath] - Base path (no extension) to extension defaults; overrides the package-relative default
 * @property {{ raw: string|null, path?: string }} [devloopsOverride] - When present, sources the devloops (primary override) layer from `raw` instead of reading `<repoRoot>/.devloops*` off disk; `raw: null` means "no .devloops at this source" (a legitimate state, distinct from omitting the option entirely, which reads disk as usual)
 * @property {{ raw: string|null, path?: string }} [defaultsOverride] - Same contract as `devloopsOverride`, for the `<repoRoot>/.pi/dev-loop/defaults*` layer
 */

/**
 * Load the dev-loop configuration with full precedence:
 *   repo .devloops > repo .pi/dev-loop/defaults.(yaml|yml|json) > extension defaults > built-in defaults
 *
 * Never throws for config-related problems.
 * Returns extension defaults (with built-in defaults as the final fallback) even when all repo-local config files are missing or broken.
 *
 * @param {LoadOptions} [options]
 * @returns {Promise<LoadResult>}
 */
export async function loadDevLoopConfig(options = {}) {
  const repoRoot = options.repoRoot ?? process.cwd();
  const configDir = path.join(repoRoot, ".pi", "dev-loop");
  const defaultsPath = path.join(configDir, "defaults");
  const devloopsPath = path.join(repoRoot, ".devloops");

  /** @type {string[]} */
  const warnings = [];
  /** @type {ConfigLoadError[]} */
  const errors = [];
  const checkoutVersion = readCheckoutVersion(repoRoot);

  let merged = { ...BUILT_IN_DEFAULTS };
  merged = await applyLayer(merged, resolveExtensionDefaultsPath(options), "extensionDefaults", warnings, errors, { warnOnMissing: true, repoRoot });


  // An override sources a repo layer's content from somewhere else (e.g. a git
  // ref) instead of this checkout's disk file. Presence of the option (even
  // `{ raw: null }`, meaning "no file at that source") switches modes; omitting
  // it reads disk. extensionDefaults always come from the running toolchain.
  const applyRepoLayer = async (override, fallbackPath, layer) => {
    if (override === undefined) {
      // A missing file leaves `merged` unchanged; an unreadable one is
      // recorded as a structured error by applyLayer.
      merged = await applyLayer(merged, fallbackPath, layer, warnings, errors, { repoRoot });
      return;
    }
    const { raw, path: overridePath = fallbackPath } = override ?? {};
    if (typeof raw !== "string") return;
    try {
      const data = parseConfigContent(raw, overridePath);
      merged = applyParsedLayer(merged, overridePath, data, layer, warnings, errors, repoRoot);
    } catch (err) {
      errors.push({
        path: overridePath,
        message: `${path.basename(overridePath)}: ${err.message}`,
        layer,
      });
    }
  };

  await applyRepoLayer(options.defaultsOverride, defaultsPath, "defaults");
  await applyRepoLayer(options.devloopsOverride, devloopsPath, "devloops");

  // Validate final merged config
  const result = DevLoopConfigSchema.safeParse(merged);
  if (!result.success) {
    errors.push({
      path: "<merged>",
      message: `Config validation failed: ${result.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      layer: "merged",
    });
    // Return merged as-is — caller gets validation errors but still has config with all layers applied
    return { config: /** @type {*} */ (merged), warnings, errors, checkoutVersion };
  }

  return { config: result.data, warnings, errors, checkoutVersion };
}

/**
 * Compile the merged config's `classify` key into the rule set every
 * `classifyFile` consumer passes, or null when the repository sets none.
 * @param {DevLoopConfig|null|undefined} config
 * @returns {import("../analysis/diff-analyzer.mjs").ClassifyRules|null}
 */
export function resolveClassifyRules(config) {
  return compileClassifyRules(config?.classify);
}

/**
 * Resolve the merged config's `validation` key. Mode defaults to `ci-only`.
 * @param {DevLoopConfig|null|undefined} config
 * @returns {{ mode: "ci-only"|"local", fullCommand: string|null, paths: Array<object> }}
 */
export function resolveValidationConfig(config) {
  const v = config?.validation ?? {};
  return { mode: v.mode ?? "ci-only", fullCommand: v.fullCommand ?? null, paths: v.paths ?? [] };
}

/**
 * Resolve the conductor model override from the merged config, or null when
 * unset (caller falls back to its own default).
 * @param {DevLoopConfig} config
 * @returns {string|null}
 */
export function resolveConductorModel(config) {
  const raw = config?.models?.conductor;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return null;
}

/** Codex selects only its conductor object; legacy concrete model policy stays isolated. */
export function resolveConductorSettings(config, { harness } = {}) {
  if (harness !== "codex") throw new Error(`Conductor execution settings require harness codex; got ${JSON.stringify(harness)}`);
  const settings = config?.models?.harnesses?.codex?.conductor;
  return { model: settings?.model ?? null, reasoningEffort: settings?.reasoningEffort ?? null };
}

/** Select one Codex role object, never borrowing omitted fields from its tier. */
export function resolveRoleSettings(config, { role, harness } = {}) {
  if (harness !== "codex" || typeof role !== "string" || !role.trim()) throw new Error("Role execution settings require a nonempty role and harness codex");
  const codex = config?.models?.harnesses?.codex;
  const tier = config?.models?.roleTiers?.[role] ?? BUILTIN_ROLE_TIERS[role];
  const settings = codex?.roles?.[role] ?? (tier !== "inherit" ? codex?.tiers?.[tier] : null);
  return { model: settings?.model ?? null, reasoningEffort: settings?.reasoningEffort ?? null };
}

export function resolveRoleDispatch(loadResult, { role, harness } = {}) {
  return resolveExecutionDispatch(loadResult, { role, harness });
}

/** Shared config-only selection for initial native dispatch and emitted coordinators. */
export function resolveConductorDispatch(loadResult, { harness } = {}) {
  return resolveExecutionDispatch(loadResult, { harness });
}

function resolveExecutionDispatch(loadResult, { role, harness }) {
  const configErrors = loadResult.errors ?? [];
  const config = configErrors.length ? null : loadResult.config;
  const settings = role === undefined ? resolveConductorSettings(config, { harness }) : resolveRoleSettings(config, { role, harness });
  return { ok: configErrors.length === 0, harness, ...(role === undefined ? { kind: "conductor" } : { kind: "role", role }), settings,
    nativeOverrides: configErrors.length ? {} : {
      ...(settings.model !== null ? { model: settings.model } : {}),
      ...(settings.reasoningEffort !== null ? { reasoning_effort: settings.reasoningEffort } : {}),
    }, configErrors };
}

/**
 * Resolve the autonomy stop-at list (gates that require operator confirmation)
 * from the merged config. Defaults to `["merge"]` when unset.
 * @param {DevLoopConfig} config
 * @returns {string[]}
 */
export function resolveAutonomyStopAt(config) {
  const base = (config?.autonomy?.stopAt && Array.isArray(config.autonomy.stopAt))
    ? [...config.autonomy.stopAt]
    : ["merge"];
  // Fail closed: humanMergeOnly forces a human stop at merge regardless of
  // what stopAt is configured (even an explicit []).
  if (resolveHumanMergeOnly(config) && !base.includes("merge")) {
    base.push("merge");
  }
  return base;
}

/**
 * True when `autonomy.humanMergeOnly` forces merge to be a human-only action
 * (the agent never merges; per-run authorization is ignored). Defaults false.
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveHumanMergeOnly(config) {
  return config?.autonomy?.humanMergeOnly === true;
}

/**
 * Authoritative gate: resolve the effective merge authorization for the agent.
 *
 * This is the single chokepoint that decides whether the agent is cleared to
 * run `gh pr merge`. When `humanMergeOnly` is set on the repo config, this
 * ALWAYS returns false — the per-run `mergeAuthorized` flag (envelope flag or
 * explicit "merge" instruction) cannot override the repo invariant. Fails
 * closed: a non-boolean `mergeAuthorized` is treated as not authorized.
 *
 * @param {boolean} mergeAuthorized per-run authorization signal
 * @param {DevLoopConfig} config merged dev-loop config
 * @returns {boolean}
 */
export function resolveEffectiveMergeAuthorized(mergeAuthorized, config) {
  if (resolveHumanMergeOnly(config)) return false;
  return mergeAuthorized === true;
}

/**
 * Authoritative gate for callers that load the config themselves and hold its
 * `{ config, errors }` load result. FAILS CLOSED on any config load/validation
 * error: `loadDevLoopConfig` never throws (it returns an `errors` array), so a
 * caller must not assume "no exception" means "config is safe". If the config
 * could not be loaded/validated, the `.devloops` file declaring `humanMergeOnly`
 * may be the very one that failed — so merge authorization is denied rather than
 * silently granted from a fallback config that lacks the invariant.
 *
 * @param {boolean} mergeAuthorized per-run authorization signal
 * @param {{ config?: DevLoopConfig, errors?: Array<unknown> }} loadResult result of `loadDevLoopConfig`
 * @returns {boolean}
 */
export function resolveEffectiveMergeAuthorizedFromLoad(mergeAuthorized, loadResult) {
  const errors = loadResult?.errors ?? [];
  if (errors.length > 0) return false;
  return resolveEffectiveMergeAuthorized(mergeAuthorized, loadResult?.config);
}

const DEFAULT_REFINEMENT_CONFIG = BUILT_IN_DEFAULTS.refinement;
const DEFAULT_WORKFLOW_CONFIG = BUILT_IN_DEFAULTS.workflow;

/**
 * Resolve one refinement config value, or its built-in default.
 * @param {DevLoopConfig} config
 * @param {"fanOut"|"mode"|"roles"|"maxCopilotRounds"|"stopOnLowSignal"|"lowSignalRoundThreshold"|"lowSignalMaxComments"} key
 * @returns {number|"parallel"|"sequential"|string[]|boolean|null}
 */
export function resolveRefinementConfig(config, key) {
  if (key === "roles") {
    return config?.refinement?.roles && Array.isArray(config.refinement.roles)
      ? [...config.refinement.roles]
      : null;
  }

  if (key === "fanOut") {
    return config?.refinement?.fanOut ?? DEFAULT_REFINEMENT_CONFIG.fanOut;
  }

  if (key === "mode") {
    return config?.refinement?.mode ?? DEFAULT_REFINEMENT_CONFIG.mode;
  }

  if (key === "maxCopilotRounds") {
    return config?.refinement?.maxCopilotRounds ?? DEFAULT_REFINEMENT_CONFIG.maxCopilotRounds;
  }

  if (key === "stopOnLowSignal") {
    return config?.refinement?.lowSignal?.enabled ?? DEFAULT_REFINEMENT_CONFIG.lowSignal.enabled;
  }

  if (key === "lowSignalRoundThreshold") {
    return config?.refinement?.lowSignal?.roundThreshold ?? DEFAULT_REFINEMENT_CONFIG.lowSignal.roundThreshold;
  }

  if (key === "lowSignalMaxComments") {
    return config?.refinement?.lowSignal?.maxComments ?? DEFAULT_REFINEMENT_CONFIG.lowSignal.maxComments;
  }

  throw new Error(`Unknown refinement config key: ${key}`);
}

/**
 * Resolve the full refinement config with built-in defaults (fanOut 3, mode
 * parallel, roles null, maxCopilotRounds 5, low-signal off/3/2), plus the
 * resolved preApproval requireCi.
 * @param {DevLoopConfig} config
 * @returns {{ fanOut: number, mode: "parallel"|"sequential", roles: string[]|null, maxCopilotRounds: number, stopOnLowSignal: boolean, lowSignalRoundThreshold: number, lowSignalMaxComments: number }}
 */
export function resolveRefinement(config) {
  const fanOut = /** @type {number} */ (resolveRefinementConfig(config, "fanOut"));
  const mode = /** @type {"parallel"|"sequential"} */ (resolveRefinementConfig(config, "mode"));
  const roles = /** @type {string[]|null} */ (resolveRefinementConfig(config, "roles"));
  const maxCopilotRounds = /** @type {number} */ (resolveRefinementConfig(config, "maxCopilotRounds"));
  const stopOnLowSignal = /** @type {boolean} */ (resolveRefinementConfig(config, "stopOnLowSignal"));
  const lowSignalRoundThreshold = /** @type {number} */ (resolveRefinementConfig(config, "lowSignalRoundThreshold"));
  const lowSignalMaxComments = /** @type {number} */ (resolveRefinementConfig(config, "lowSignalMaxComments"));
  // Centralize the pre-approval CI opt-out here so every caller building
  // its refinement config from resolveRefinement honors
  // gates.preApproval.requireCi: false.
  const preApprovalRequireCi = resolveGateConfig(config, "preApproval").requireCi;
  return { fanOut, mode, roles, maxCopilotRounds, stopOnLowSignal, lowSignalRoundThreshold, lowSignalMaxComments, preApprovalRequireCi };
}

/**
 * Resolve and validate ONE gate's raw `blockCleanOnFindingSeverities` value
 * against the schema's severity vocabulary, returning the normalized/deduped
 * list (or the ["high"] default when the key is absent). Shared by
 * resolveGateConfig, which calls this for every GateConfig-typed gate on
 * every invocation (see that function's @throws doc) so an invalid list on
 * any gate refuses eagerly, not only when that specific gate is requested.
 *
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"|"spike"} gate
 * @returns {string[]}
 * @throws {Error} when `gate`'s PRESENT `blockCleanOnFindingSeverities` key
 *   is schema-invalid (non-array, empty, or containing an out-of-vocabulary
 *   entry).
 */
function resolveBlockingSeverities(config, gate) {
  const rawBlocking = config?.gates?.[gate]?.blockCleanOnFindingSeverities;
  if (rawBlocking === undefined) return ["high"];
  if (!Array.isArray(rawBlocking)) {
    throw new Error(
      `Config validation failed: gates.${gate}.blockCleanOnFindingSeverities must be an array ` +
      `of defect severities, got ${formatConfigValue(rawBlocking)}. ` +
      `Fix the config before gate operations can proceed.`
    );
  }
  if (rawBlocking.length === 0) {
    throw new Error(
      `Config validation failed: gates.${gate}.blockCleanOnFindingSeverities is empty; ` +
      `the schema requires at least one blocking severity, and an empty list would make the gate block on nothing. ` +
      `Fix the config before gate operations can proceed.`
    );
  }
  const invalid = rawBlocking.filter((s) => typeof s !== "string" || !BLOCKING_SEVERITY_SPELLING_SET.has(s));
  if (invalid.length > 0) {
    throw new Error(
      `Config validation failed: gates.${gate}.blockCleanOnFindingSeverities contains ` +
      `value(s) outside the schema's severity vocabulary: ${invalid.map((s) => formatConfigValue(s)).join(", ")}. ` +
      `Allowed (exact spellings): ${BLOCKING_SEVERITY_SPELLINGS.join(", ")} ` +
      `(the legacy spellings normalize to high/medium/low). ` +
      `Fix the config before gate operations can proceed.`
    );
  }
  return [...new Set(rawBlocking.map((s) => normalizeSeverity(s)))];
}

/**
 * Resolve one gate configuration object from the merged config.
 *
 * The returned shape is the STABLE, resolved view every other angle resolver
 * builds on: `mandatoryAngles`/`excludeAngles`/`dynamicAngles`/`additiveAngles`
 * are derived here from the unified `gates.<gate>.angles` array (`mandatory` /
 * `enabled: false` per entry) and `gates.<gate>.dynamic`, so downstream
 * consumers keep reading the flat field names. `angles: null` means the
 * key was absent (fall back to skill defaults); an empty array is a real
 * configured "no angles".
 *
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"|"spike"} gate
 * @returns {{ angles: string[]|null, excludeAngles: string[], mandatoryAngles: string[], required: boolean, requireCi: boolean, blockCleanOnFindingSeverities: string[], dynamicAngles: boolean, additiveAngles: boolean, mediumFixWindow: number, maxReviewRounds: number, inlineSeverityFloor: string, tiers: Array<{name: string, match: object, angles: string[]}>, angleCategoryBindings: Record<string, {categories: string[], kinds: string[]}> }}
 * @throws {Error} when ANY gate's (not only the requested one's) PRESENT
 *   `blockCleanOnFindingSeverities` is schema-invalid (non-array, empty, or an
 *   out-of-vocabulary entry). Validated EAGERLY across all three gates on every
 *   call so a single-gate consumer can never produce a side effect while a
 *   DIFFERENT gate's severity list is invalid. Dispatch-ergonomics keys degrade
 *   quietly instead (resolveMaxAnglesPerGroup/resolveFanoutGroups); the key that
 *   decides what blocks a clean verdict refuses, fail-closed. An ABSENT key
 *   falls back to the default.
 */
export function resolveGateConfig(config, gate) {
  const gateConfig = config?.gates?.[gate];
  // Eagerly validate every gate's blockCleanOnFindingSeverities (not just the
  // requested one) so an invalid list on ANY gate refuses up front. See @throws.
  let blockCleanOnFindingSeverities = ["high"];
  for (const g of GATE_KEYS) {
    const resolved = resolveBlockingSeverities(config, g);
    if (g === gate) blockCleanOnFindingSeverities = resolved;
  }
  const maxReviewRounds = gateConfig?.maxReviewRounds ?? 2;
  if (!Number.isInteger(maxReviewRounds) || maxReviewRounds < 0) {
    throw new Error(`gates.${gate}.maxReviewRounds must be a non-negative integer (0 disables the cap); got ${JSON.stringify(gateConfig.maxReviewRounds)}`);
  }
  const entries = normalizeAngleEntries(gateConfig?.angles);
  // An explicitly-empty array is a real configured "no angles" — distinct from
  // the key being absent (angles: null → fall back to skill defaults).
  const hasAngles = Array.isArray(gateConfig?.angles);
  return {
    angles: hasAngles ? entries.filter((e) => e.enabled !== false).map((e) => e.name) : null,
    excludeAngles: entries.filter((e) => e.enabled === false).map((e) => e.name),
    mandatoryAngles: entries.filter((e) => e.enabled !== false && e.mandatory === true).map((e) => e.name),
    required: gateConfig?.required ?? true,
    requireCi: gateConfig?.requireCi ?? true,
    dynamicAngles: gateConfig?.dynamic?.subtractive ?? true,
    additiveAngles: gateConfig?.dynamic?.additive ?? false,
    // Normalized + deduped at the resolve boundary so every consumer sees
    // canonical spellings only (anything outside the vocabulary already threw).
    blockCleanOnFindingSeverities,
    // mediumFixWindow wins; worthFixingNowFixWindow is the deprecated alias,
    // still honored so an unmigrated config keeps its window.
    mediumFixWindow: gateConfig?.mediumFixWindow ?? gateConfig?.worthFixingNowFixWindow ?? 3,
    maxReviewRounds,
    inlineSeverityFloor: gateConfig?.inlineSeverityFloor ?? "medium",
    tiers: gateConfig?.tiers ?? [],
    // Per-angle category/file-kind bindings for enabled entries that declare
    // them, so dynamic resolution can select a consumer angle by diff instead
    // of forcing it mandatory. Only entries WITH a declaration appear here;
    // everything else keeps today's behavior.
    angleCategoryBindings: Object.fromEntries(
      entries
        .filter((e) => e.enabled !== false && (e.categories || e.kinds))
        .map((e) => [e.name, { categories: e.categories ?? [], kinds: e.kinds ?? [] }]),
    ),
  };
}

/**
 * Resolve whether fan-out/fan-in evidence is required for a gate verdict.
 * Default-on (opt-out): ON unless `gates.requireFanoutEvidence` is false. The
 * `!== false` test (not `=== true`) keeps the opt-out robust for
 * programmatically-built configs that bypass schema defaulting. See
 * skills/docs/gate-review-sub-loop-contract.md.
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveRequireFanoutEvidence(config) {
  return config?.gates?.requireFanoutEvidence !== false;
}

/**
 * ABSOLUTE minimum distinct reviewer count for a fanout_fanin ledger to
 * satisfy requireFanoutProvenance; the effective read-time floor scales to
 * max(this, the ledger's fresh-angle count). A floor of 2 is the smallest
 * count that is not a single agent; it raises the bar but does not prove
 * independence (provenance is self-reported — see the honest caveat in
 * skills/docs/gate-review-sub-loop-contract.md).
 */
export const FANOUT_PROVENANCE_MIN_REVIEWERS = 2;

/**
 * Resolve whether fan-out provenance is required for a fanout_fanin verdict.
 * Default-OFF (opt-in): a strict `=== true` test keeps behavior byte-identical
 * unless a repo sets `gates.requireFanoutProvenance: true`. Layered on top of
 * fan-out evidence enforcement. See skills/docs/gate-review-sub-loop-contract.md.
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveRequireFanoutProvenance(config) {
  return config?.gates?.requireFanoutProvenance === true;
}

/**
 * Resolve whether a fan-out provenance entry naming an angle outside the
 * gate's configured pool should FAIL (default) or only WARN.
 *
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveRejectForeignAngles(config) {
  return config?.gates?.rejectForeignAngles !== false;
}

/**
 * Resolve whether the consolidated gate findings should ALSO post as a second
 * marker-tagged PR comment. False unless `gates.postFindingsComments === true`
 * (opt-in duplication; the verdict review is already the findings surface). The
 * disposition ledger is written regardless.
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveGatePostFindingsComments(config) {
  return config?.gates?.postFindingsComments === true;
}

/**
 * Resolve local implementation light mode: null when disabled (absent or
 * enabled=false), else { maxFiles, maxLines }.
 * @param {DevLoopConfig} config
 * @returns {{ maxFiles: number, maxLines: number } | null}
 */
export function resolveLightMode(config) {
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
      ? cfg.riskPaths.filter((p) => typeof p === "string" && p.trim().length > 0)
      : [],
  };
}

/**
 * Resolve the issue-less PR-first any-scope opt-in. True only when
 * `localImplementation.issueless` is exactly `true`; absent/false/malformed
 * resolve to false (fail closed).
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveIssuelessEnabled(config) {
  return config?.localImplementation?.issueless === true;
}

/**
 * Resolve the effective Copilot review round cap for a PR. Full PRs use
 * `refinement.maxCopilotRounds` (default 5); light-dispatched PRs compose as
 * min(lightMode.maxCopilotRounds ?? 1, refinement.maxCopilotRounds), so
 * `refinement.maxCopilotRounds: 0` disables Copilot rounds everywhere.
 * @param {DevLoopConfig} config
 * @param {{ lightweight?: boolean }} [options]
 * @returns {number}
 */
export function resolveEffectiveCopilotRoundCap(config, { lightweight = false } = {}) {
  // Clamp here, not only in the zod schema: programmatically-built config
  // objects bypass schema defaulting/validation, and a negative cap must never
  // reach round-cap comparisons.
  const maxCopilotRounds = Math.max(0, /** @type {number} */ (resolveRefinementConfig(config, "maxCopilotRounds")));
  if (!lightweight) return maxCopilotRounds;
  const lightMaxRounds = config?.localImplementation?.lightMode?.maxCopilotRounds;
  const effectiveLightCap = typeof lightMaxRounds === "number" && Number.isFinite(lightMaxRounds)
    ? Math.max(0, lightMaxRounds)
    : 1;
  return Math.min(effectiveLightCap, maxCopilotRounds);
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
 * (review-dispatch-plan.mjs). Every glob is deliberately OVER-inclusive per the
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
  "packages/core/src/config/config.mjs",
  "packages/core/src/config/extension-defaults.yaml",
  "scripts/loop/check-size-budget.mjs",
  "scripts/loop/check-adr-tripwire.mjs",
  "scripts/loop/resolve-gate-dispatch.mjs",
  "scripts/loop/detect-change-scope.mjs",
  "scripts/github/detect-checkpoint-evidence.mjs",
  "scripts/github/upsert-checkpoint-verdict.mjs",
  "scripts/github/emit-fanout-dispatch.mjs",
  "scripts/loop/consolidate-fanin.mjs",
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

export function isScopeCountExcluded(path) {
  // matchesGlob rewrites backslashes, but git emits "/" separators, so a literal
  // backslash is a filename character and must not widen the exclusion (fail closed).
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
 * @param {string} baseText
 * @param {string} headText
 * @returns {boolean}
 */
export function isVersionOnlyManifestChange(baseText, headText) {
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
  const strip = (manifest) => {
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
 * @param {unknown} changedFiles — repo-relative paths, or anything non-array (ambiguous)
 * @param {string[]} [extraDenylist] — additive globs from config; never replaces the floor
 * @param {string[]} [versionOnlyManifests] — changed manifests proven version-only; absent means no exemption
 * @returns {boolean}
 */
export function touchesRiskPath(changedFiles, extraDenylist = [], versionOnlyManifests = []) {
  if (!Array.isArray(changedFiles)) return true;
  const extra = Array.isArray(extraDenylist) ? extraDenylist : [];
  const full = [...RISK_PATH_DENYLIST_DEFAULT, ...extra];
  const withoutManifest = [...RISK_PATH_DENYLIST_DEFAULT.filter((g) => !MANIFEST_DENYLIST_GLOBS.includes(g)), ...extra];
  const exempt = new Set(Array.isArray(versionOnlyManifests) ? versionOnlyManifests : []);
  return changedFiles.some((f) => {
    const posix = String(f).replace(/\\/g, "/");
    return (exempt.has(posix) ? withoutManifest : full).some((pattern) => matchesGlob(posix, pattern));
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
 * @param {{ outcome?: string, tierLogicLoc?: { t1?: number } }|null|undefined} sizeOutcome
 * @returns {boolean}
 */
export function isSizeOutcomeT1Clean(sizeOutcome) {
  if (sizeOutcome == null || typeof sizeOutcome !== "object") return false;
  if (sizeOutcome.outcome !== "pass") return false;
  const t1 = sizeOutcome.tierLogicLoc?.t1;
  return typeof t1 === "number" && Number.isFinite(t1) && t1 === 0;
}

/**
 * True when any changed file is a dev-loop config-source path. One shared
 * predicate: a diff that edits the config source could reclassify its own code.
 * @param {string[]} changedFiles
 * @returns {boolean}
 */
export function touchesConfigSource(changedFiles) {
  return changedFiles.some((f) => isDevLoopConfigSourcePath(f));
}

/**
 * The one light-mode over-cap decision, shared by gate dispatch and lightweight
 * startup eligibility: weighted logic LOC (`sizeOutcome.wholeLogicLoc`) above
 * `maxLines`, or the non-doc file count above `maxFiles`. An unreadable input
 * never counts as over; `locValid` tells the caller whether the LOC was usable.
 * @param {DevLoopConfig} config
 * @param {{ maxFiles: number, maxLines: number }} threshold
 * @param {{ changedFiles?: string[], sizeOutcome?: { wholeLogicLoc?: number }|null }} facts
 * @returns {{ over: boolean, locValid: boolean }}
 */
export function lightModeCapState(config, threshold, { changedFiles, sizeOutcome } = {}) {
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
 * @param {DevLoopConfig} config
 * @param {string[]} changedFiles
 * @returns {number}
 */
export function countLightModeFiles(config, changedFiles) {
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
 *
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"} gate
 * @param {object} facts
 * @param {string[]} [facts.changedFiles] repo-relative changed-file paths; absent/non-array fails safe to full_fanout
 * @param {{ outcome?: "pass"|"escalate"|"block", wholeLogicLoc?: number, tierLogicLoc?: { t1?: number } }|null} [facts.sizeOutcome] check-size-budget.mjs's computeSizeBudget outcome; absent/null fails safe to full_fanout
 * @param {boolean} [facts.hasFullLabel]           `gate:full` label present on the PR
 * @param {string[]} [facts.inlineFindingSeverities] severities from the inline pass (escalation phase)
 * @param {string[]} [facts.versionOnlyManifests] changed `package.json` paths proven version-only (see touchesRiskPath); absent means no exemption
 * @param {boolean} [facts.hasLightTrack] a verified operator light-track grant binds this PR (GATE-EXEC-PROPORTIONALITY): step 3 is skipped, and the size outcome must list zero `unclassifiedPaths` (a missing list is ambiguity); every other floor applies unchanged. An inline result then carries the reason `operator_light_track`
 * @param {string|null} [facts.lightTrackSource] the grant's target (`issue #<n>` or `PR #<n>`), returned as `source` on an `operator_light_track` result
 * @returns {{ mode: "inline"|"full_fanout", reason: string, threshold: ({maxFiles:number,maxLines:number,riskPaths:string[]})|null, source?: string|null }}
 */
export function resolveGateDispatchMode(config, gate, { changedFiles, sizeOutcome, hasFullLabel = false, inlineFindingSeverities, versionOnlyManifests, hasLightTrack = false, lightTrackSource = null } = {}) {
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
  // Both cap inputs read the head config's `classify` rules, so a diff that edits
  // the config source could reclassify its own code as docs. Fail closed.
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

/**
 * Default auto-chunk size for ungrouped angles. Mirrors the
 * zod default on `gates.fanout.maxAnglesPerGroup`.
 */
export const DEFAULT_MAX_ANGLES_PER_GROUP = 5;

/**
 * Default concurrent-dispatch-unit cap per wave. Mirrors the
 * zod default on `gates.fanout.maxConcurrent`; consumed by
 * `scheduleFanoutWaves` (@dev-loops/core/loop/gate-fanin).
 */
export const DEFAULT_FANOUT_MAX_CONCURRENT = 5;

/**
 * Resolve `gates.fanout.sequential` (default false). Serial one-at-a-time
 * dispatch of heavy reviewers so each writes its evidence before the next
 * starts. Separate from `maxConcurrent`. The shipped default stays false for
 * cross-harness non-regression.
 * @param {DevLoopConfig} config
 * @returns {boolean}
 */
export function resolveFanoutSequential(config) {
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
 * @param {DevLoopConfig} config
 * @param {Record<string, string|undefined>} [env] — defaults to `process.env`
 * @returns {number}
 */
export function resolveFanoutEffectiveConcurrency(config, env = process.env) {
  const base = resolveFanoutSequential(config) ? 1 : resolveFanoutMaxConcurrent(config);
  return isClaudeHarness(env) ? Math.min(base, CLAUDE_MAX_EFFECTIVE_CONCURRENT) : base;
}

/**
 * Resolve `gates.fanout.maxAnglesPerGroup` (default 5, min 1). Defensive,
 * independent of zod: a non-integer or sub-1 value falls back to the default so
 * a malformed raw merged config (which loadDevLoopConfig still returns) never
 * crashes Phase 2.
 * @param {DevLoopConfig} config
 * @returns {number}
 */
export function resolveMaxAnglesPerGroup(config) {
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
 * @param {DevLoopConfig|null} config
 * @param {"draft"|"preApproval"|"review"|string} gate
 * @param {{ sizeOutcome?: object|null, changedFiles?: string[], hasFullLabel?: boolean }} [facts]
 * @returns {{ tier: { maxWholeLogicLoc: number, maxAnglesPerUnit: number, maxFiles?: number }|null, reason: string }}
 */
export function resolveFanoutSizeTier(config, gate, { sizeOutcome, changedFiles, hasFullLabel = false } = {}) {
  const fanout = config?.gates?.fanout;
  const tiers = fanout?.sizeTiers;
  const none = (reason) => ({ tier: null, reason });
  if (!Array.isArray(tiers) || tiers.length === 0) return none("size_tiers_unconfigured");
  if (fanout.mode === "per-angle") return none("per_angle_mode");
  if (gate !== "draft" && gate !== "preApproval") return none("gate_not_tiered");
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
 * @param {DevLoopConfig} config
 * @returns {number}
 */
export function resolveFanoutMaxConcurrent(config) {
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
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"|"spike"} gate unused today — fan-out grouping
 *   is a global policy, accepted for symmetry with the other resolvers.
 * @param {string[]} resolvedAngles this round's resolved angle names
 * @param {{ fullLabel?: boolean }} [options] — retained no-op (see above).
 * @returns {{ name: string, angles: string[] }[]}
 */
export function resolveFanoutGroups(config, gate, resolvedAngles, { fullLabel = false } = {}) {
  const angles = Array.isArray(resolvedAngles)
    ? [...new Set(resolvedAngles.filter((a) => typeof a === "string" && a.trim().length > 0).map((a) => a.trim()))]
    : [];
  const perAngleGroups = () => angles.map((name) => ({ name, angles: [name] }));
  // per-angle: bypass configured groups, one singleton unit per angle. gate:full
  // does not take this branch (ADR 0048): fullLabel is a no-op here.
  const fanout = config?.gates?.fanout ?? {};
  if (fanout.mode === "per-angle") return perAngleGroups();
  const angleSet = new Set(angles);
  const rawGroups = Array.isArray(fanout.groups) ? fanout.groups : [];
  const configuredGroups = [];
  const seenGroupNames = new Set();
  for (const group of rawGroups) {
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    const name = typeof group.name === "string" ? group.name.trim() : "";
    if (name.length === 0 || seenGroupNames.has(name)) continue;
    const groupAngles = Array.isArray(group.angles)
      ? [...new Set(group.angles.filter((a) => typeof a === "string" && a.trim().length > 0).map((a) => a.trim()))]
      : [];
    if (groupAngles.length === 0) continue;
    seenGroupNames.add(name);
    configuredGroups.push({ name, angles: groupAngles });
  }
  const grouped = new Set();
  const result = [];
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
 * @param {string[]} chunk — non-empty, deterministically ordered
 * @param {Set<string>} usedNames — already-emitted unit names (mutated by caller)
 * @returns {string}
 */
function stableAutoChunkUnitName(chunk, usedNames) {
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
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"} gate
 * @returns {string[]|null}
 */
export function resolveGateAngles(config, gate) {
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
 * @param {DevLoopConfig} config
 * @returns {string[]}
 */
export function resolveAnglePool(config) {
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
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"|"spike"} gate
 * @returns {{ mandatoryAngles: string[], pool: string[]|null }}
 */
export function resolveGateAngleContract(config, gate) {
  const gateConfig = resolveGateConfig(config, gate);
  const mandatoryAngles = gateConfig.mandatoryAngles.filter((a) => !gateConfig.excludeAngles.includes(a));
  let pool = resolveGateContractBasePool(config, gate);
  // The security-seam override may record threat-model even when the gate does
  // not pool it, so it is never a foreign angle. It runs only through the override.
  if (pool !== null && SEAM_GATES.has(gate) && !pool.includes(SECURITY_SEAM_ANGLE)) pool = [...pool, SECURITY_SEAM_ANGLE];
  return { mandatoryAngles, pool };
}

// The contract pool before the seam widening: the static angle set, widened to
// the global catalog under additiveAngles, with excludeAngles a hard ceiling.
function resolveGateContractBasePool(config, gate) {
  const gateConfig = resolveGateConfig(config, gate);
  const pool = resolveGateAngles(config, gate);
  if (!gateConfig.additiveAngles || pool === null) return pool;
  return [...new Set([...pool, ...resolveAnglePool(config)])].filter((a) => !gateConfig.excludeAngles.includes(a));
}

/** Angle the gate-review contract never drops on a SECURITY_SENSITIVE_SEAM diff. */
const SECURITY_SEAM_ANGLE = "threat-model";
/** Gate keys whose rounds the seam override applies to. */
const SEAM_GATES = new Set(["draft", "preApproval"]);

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
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"|"spike"} gate
 * @param {object} facts
 * @param {string[]} [facts.changedFiles] — repo-relative changed file paths for this diff
 * @param {number} [facts.filesChanged] — count of changed files
 * @param {number} [facts.linesChanged] — count of changed lines (added + deleted)
 * @param {boolean} [facts.hasFullLabel] — `gate:full` label present on the PR
 * @returns {{ tier: string|null, angles: string[]|null, reason: string }}
 */
export function resolveGateTier(config, gate, { changedFiles, filesChanged, linesChanged, hasFullLabel = false } = {}) {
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
    ? rawRiskPaths.filter((p) => typeof p === "string" && p.trim().length > 0)
    : [];
  // Fail closed like isScopeCountExcluded: git emits "/" separators, so a backslash,
  // a leading "/" or a "."/".." segment is never inside a disposable glob.
  const insidePathGlobs = (file, globs) => {
    const p = String(file);
    if (p.includes("\\") || p.startsWith("/") || p.split("/").some((s) => s === "." || s === "..")) return false;
    return globs.some((g) => matchesGlob(p, g));
  };
  const matched = tiers.find((t) => {
    const match = t.match ?? {};
    if (Array.isArray(match.kinds) && !kinds.every((k) => match.kinds.includes(k))) return false;
    if (Array.isArray(match.paths)) {
      if (!changedFiles.every((f) => insidePathGlobs(f, match.paths))) return false;
      if (touchesRiskPath(changedFiles, riskPaths)) return false;
    }
    if (typeof match.maxFiles === "number" && filesChanged > match.maxFiles) return false;
    if (typeof match.maxLines === "number" && linesChanged > match.maxLines) return false;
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
 * Best-effort angle selection for a diff no diff-class tier matched (an
 * unclassifiable file, a dev-loop config-source delta, or no tier configured).
 * Uncertainty selects the mandatory floor plus the lenses the diff still
 * justifies — the always-include lens and any consumer angle whose declared
 * category/kind binding intersects the diff. It is never the whole pool,
 * except for the degenerate gate whose pool holds neither a mandatory nor an
 * always-include angle: an empty best-effort selection falls back to the static
 * pool (fail-closed — more angles, not fewer) rather than returning nothing.
 *
 * `dynamic.subtractive: false` is the documented opt-out ("restore the full
 * static angle pool"); this returns the static pool unchanged, mirroring
 * resolveGateAnglesDynamic's `!gateConfig.dynamicAngles` branch so the composer
 * and the resolver agree for the same diff.
 *
 * This composer has no diff TEXT (only the changed-file list), so it can bind
 * on file kinds but not on hunk-derived change categories. Except for the
 * `gate:full` path, it is therefore a lower bound: the round's authoritative
 * angle set is resolved by resolveGateAnglesDynamic, which can add lenses bound
 * to real change categories. On `gate:full`, the composer deliberately returns
 * the full static pool and is instead a superset of the dynamic resolver.
 */
function selectFloorPlusJustifiedAngles(config, gate, changedFiles) {
  const gateConfig = resolveGateConfig(config, gate);
  // Documented opt-out: `dynamic.subtractive: false` restores the full static
  // pool. Mirror resolveGateAnglesDynamic's `!gateConfig.dynamicAngles` branch
  // so the composer and the resolver never disagree under an explicit operator
  // config (both are callers of the same selection contract).
  if (!gateConfig.dynamicAngles) return resolveGateAngles(config, gate) ?? [];
  const { mandatoryAngles } = resolveGateAngleContract(config, gate);
  const pool = resolveGateAngles(config, gate) ?? [];
  const candidatePool = pool.filter((a) => !mandatoryAngles.includes(a));
  const validChangedFiles = (Array.isArray(changedFiles) ? changedFiles : [])
    .filter((f) => typeof f === "string" && f.trim().length > 0);
  const rules = resolveClassifyRules(config);
  const fileKinds = [...new Set(validChangedFiles.map((f) => classifyFile(f, rules)))];
  const { recommendedAngles } = resolveDynamicAngles({
    configuredAngles: candidatePool,
    changeCategories: [],
    fileKinds,
    angleDeclarations: gateConfig.angleCategoryBindings,
  });
  const selected = [...new Set([...mandatoryAngles, ...recommendedAngles])];
  return selected.length > 0 ? selected : pool;
}

/**
 * The gate-coordinator-owned deterministic review-proportionality plan
 * (GATE-EXEC-PROPORTIONALITY, gate-review-sub-loop-contract.md): a single,
 * pure composition of the existing decision functions so "the plan" (angle
 * set + execution mode + grouping) is one testable, persistable object.
 * Delegates entirely to {@link resolveGateDispatchMode} (mode, including the
 * non-overridable size-cap/risk-path/size-outcome/ambiguity floors),
 * {@link resolveGateTier} (angle set AND diff-classification),
 * {@link resolveDynamicAngles} (no-tier best-effort selection), and {@link
 * resolveFanoutGroups} (dispatch-unit grouping). No git I/O, no logic
 * of its own beyond the floor-vs-tier precedence below: this is the ONE place
 * the gate coordinator (emit) and the merge gate (re-verify) compose mode + angles +
 * grouping, so they can never drift onto two different floor implementations.
 *
 * Floor-vs-tier precedence: every fired floor affects DISPATCH only. A
 * RISK-signal floor — the risk-path denylist (`risk_path_touch`), a non-clean/
 * ambiguous size-budget outcome (`size_outcome_*`,
 * `size_outcome_unavailable`), missing changed-file evidence
 * (`changed_files_unavailable`), or an unclassifiable diff
 * (`resolveGateTier`'s `unclassifiable_file`) — ALWAYS forces `full_fanout`,
 * as does the hard size cap (`over_threshold`). The angle SET remains the
 * matched tier or, when no tier matched, the mandatory floor plus the lenses
 * justified by the changed-file kinds. It never widens to the full untriered
 * pool merely because a floor fired. A `gate:full` label (which self-bypasses
 * tier matching) and disabled light mode continue to govern dispatch mode
 * independently; `light_mode_disabled` is not a floor.
 *
 * @param {DevLoopConfig} config
 * @param {"draft"|"preApproval"} gate
 * @param {object} facts
 * @param {{ filesChanged?: number, linesChanged?: number, rawFilesChanged?: number, rawLinesChanged?: number }} [facts.scope]
 *   The light-mode cap reads `sizeOutcome.wholeLogicLoc` and `changedFiles`, not
 *   this scope. Tier matching reads the unfiltered `raw*` counts when present,
 *   matching resolveGateAnglesDynamic.
 * @param {string[]} [facts.changedFiles]
 * @param {{ outcome?: "pass"|"escalate"|"block", wholeLogicLoc?: number, tierLogicLoc?: { t1?: number } }|null} [facts.sizeOutcome]
 * @param {boolean} [facts.hasFullLabel]
 * @param {string[]} [facts.inlineFindingSeverities]
 * @param {string[]} [facts.versionOnlyManifests] reaches the dispatch floor only; tier matching still sees every changed `package.json`
 * @param {boolean} [facts.hasLightTrack] a verified light-track grant; see {@link resolveGateDispatchMode}
 * @param {string|null} [facts.lightTrackSource] the grant's target, echoed as `source` on an `operator_light_track` plan
 * @returns {{ mode: "inline"|"full_fanout", angles: string[]|null, groups: { name: string, angles: string[] }[], reason: string, source?: string, floors: { sizeCap: boolean, riskPath: boolean, sizeOutcome: boolean, ambiguity: boolean, unclassifiable: boolean } }}
 */
export function resolveReviewProportionality(config, gate, {
  scope,
  changedFiles,
  sizeOutcome,
  hasFullLabel = false,
  inlineFindingSeverities,
  versionOnlyManifests,
  hasLightTrack = false,
  lightTrackSource = null,
} = {}) {
  const dispatch = resolveGateDispatchMode(config, gate, { changedFiles, sizeOutcome, hasFullLabel, inlineFindingSeverities, versionOnlyManifests, hasLightTrack, lightTrackSource });
  const tier = resolveGateTier(config, gate, {
    changedFiles,
    filesChanged: scope?.rawFilesChanged ?? scope?.filesChanged,
    linesChanged: scope?.rawLinesChanged ?? scope?.linesChanged,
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
  // dispatch mode only; angle selection remains tiered or best-effort.
  const dispatchFloorFired = floors.riskPath || floors.sizeOutcome || floors.ambiguity;
  const floored = dispatchFloorFired || floors.unclassifiable;
  const mode = floored ? "full_fanout" : dispatch.mode;
  const reason = floored && !dispatchFloorFired ? "unclassifiable_diff" : dispatch.reason;
  // The mandatory-angle floor is present either way: a tier match already
  // unions mandatoryAngles in (resolveGateTier), and the no-tier best-effort
  // selection does the same union — see AC-4 "mandatory angles combined,
  // never dropped". A `gate:full` label is the explicit "run everything"
  // escape hatch (ADR 0048): it keeps forcing the full configured pool, which
  // is also what resolveGateTier's gate_full_label bypass left in place before
  // best-effort selection existed.
  const staticAngles = resolveGateAngles(config, gate);
  const angles = hasFullLabel
    ? staticAngles
    : (tier.angles ?? (staticAngles === null ? null : selectFloorPlusJustifiedAngles(config, gate, changedFiles)));
  const groups = resolveFanoutGroups(config, gate, angles ?? [], { fullLabel: hasFullLabel });
  return Object.freeze({
    mode,
    angles,
    groups,
    reason,
    floors,
    ...(dispatch.source ? { source: dispatch.source } : {}),
  });
}

/**
 * Resolve gate angles dynamically when `dynamicAngles` is enabled.
 *
 * Diff analysis (../analysis/*) filters the configured angle list to angles
 * relevant to the change set. When `dynamic.subtractive: false`, returns the
 * full configured list. Without a diff, ordinary callers keep that static pool
 * while floor-aware callers use mandatory-floor best-effort selection. When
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
 * forces `full_fanout` DISPATCH and refuses an explicit override, but the angle
 * SET is always the tier-or-dynamic best-effort selection below; uncertainty
 * never widens it to the full untriered pool. Omitted (default), this resolves
 * exactly as before — a caller that does not have size-budget evidence to hand
 * is unaffected.
 *
 * @param {import("./types.js").DevLoopConfig} config
 * @param {"draft"|"preApproval"} gate
 * @param {object} [options]
 * @param {{ nameStatusOutput: string, diffOutput?: string }} [options.diff]
 * @param {boolean} [options.hasFullLabel] — `gate:full` label present on the PR (bypasses tier resolution)
 * @param {boolean} [options.checkFloors] — opt into the GATE-EXEC-PROPORTIONALITY floor check above
 * @param {{ outcome?: "pass"|"escalate"|"block", wholeLogicLoc?: number, tierLogicLoc?: { t1?: number } }|null} [options.sizeOutcome] — only consulted when `checkFloors` is true
 * @param {boolean} [options.seamFirstRound] — true in a draft_gate round, or in a pre_approval_gate round at a head where no draft_gate round ran threat-model (caller-derived; defaults to true only for `draft`); only then does a SECURITY_SENSITIVE_SEAM diff force threat-model past `enabled: false`, so a pre_approval_gate round after a draft round at the same head does not re-run it
 * @param {string[]} [options.explicitAngles] — caller-supplied verbatim override (e.g. CLI `--angles`); wins over tier/dynamic resolution but NEVER over a fired floor above (a fired floor refuses the override and continues to tier/dynamic best-effort selection); a SECURITY_SENSITIVE_SEAM diff still adds threat-model to the explicit set (when seamFirstRound)
 * @returns {{ recommendedAngles: string[] | null, skippedAngles: string[], reasons: Record<string,string>, dynamicAnglesActive: boolean, addedAngles: string[], addedReasons: Record<string,string> }}
 */
export async function resolveGateAnglesDynamic(config, gate, options = {}) {
  const result = await selectGateAnglesDynamic(config, gate, options);
  if (!Array.isArray(result.recommendedAngles)) return result;
  // Config-disabled angles never reach the pool, so record each as a dropped
  // entry; no angle drop is silent.
  const missing = resolveGateConfig(config, gate).excludeAngles
    .filter((a) => !result.recommendedAngles.includes(a) && !result.skippedAngles.includes(a));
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
async function applySeamOverride(config, gate, diff, result, seamFirstRound) {
  const { recommendedAngles, skippedAngles, reasons } = result;
  if (!diff || !seamFirstRound || !SEAM_GATES.has(gate) || recommendedAngles.includes(SECURITY_SEAM_ANGLE)) return result;
  const { analyzeDiff } = await import("../analysis/diff-analyzer.mjs");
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

async function selectGateAnglesDynamic(config, gate, { diff, hasFullLabel = false, checkFloors = false, sizeOutcome, explicitAngles, seamFirstRound = gate === "draft" } = {}) {
  // Tier scope facts: changedFiles/filesChanged from T0, linesChanged from T1's
  // real added+deleted count (analyzeDiff's inferred-category path reports a
  // fake 0 for an unambiguous docs-only diff — see analyzeT1/analyzeDiff).
  let changedFiles;
  let filesChanged;
  let linesChanged;
  let prosePresent = false;
  if (diff) {
    const { analyzeT0, analyzeT1 } = await import("../analysis/diff-analyzer.mjs");
    const rules = resolveClassifyRules(config);
    const t0 = analyzeT0(diff.nameStatusOutput, rules);
    // AC5: a rename row feeds BOTH endpoints, matching the `--no-renames` readers
    // in resolve-gate-dispatch and detect-change-scope (analyzeT0 keeps only the destination).
    const renameSources = diff.nameStatusOutput.split("\n")
      .map((line) => line.split("\t"))
      .filter((parts) => parts.length >= 3 && parts[0].startsWith("R"))
      .map((parts) => parts[1].replace(/\\/g, "/"))
      .filter((p) => p && !t0.files.includes(p));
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
  // A fired floor refuses an explicit --angles override. Selection falls
  // through to the same tier/dynamic best-effort path as every other diff.
  // An explicit --angles set still gets the security-seam override.
  // An explicit empty set is returned unchanged so the writer's empty-selection
  // refusal still fires; the seam override must not turn it into a non-empty set.
  if (Array.isArray(explicitAngles) && !floorFired && explicitAngles.length === 0) {
    return {
      recommendedAngles: [],
      skippedAngles: [],
      reasons: {},
      dynamicAnglesActive: false,
      addedAngles: [],
      addedReasons: {},
    };
  }
  if (Array.isArray(explicitAngles) && !floorFired) {
    return applySeamOverride(config, gate, diff, {
      recommendedAngles: [...explicitAngles],
      skippedAngles: [],
      reasons: {},
      dynamicAnglesActive: false,
      addedAngles: [],
      addedReasons: {},
    }, seamFirstRound);
  }
  const tierResult = resolveGateTier(config, gate, { changedFiles, filesChanged, linesChanged, hasFullLabel });
  if (tierResult.tier) {
    const configuredAngles = resolveGateAngles(config, gate) ?? [];
    let recommendedAngles = tierResult.angles;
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
    return { recommendedAngles: null, skippedAngles: [], reasons: {}, dynamicAnglesActive: false, addedAngles: [], addedReasons: {} };
  }

  if (!gateConfig.dynamicAngles || !diff) {
    // No diff to select on (a thin briefing) or dynamic resolution explicitly
    // disabled by config. An explicitly disabled resolver keeps its static pool
    // — that is the config asking for every angle. When dynamic resolution is
    // enabled, a floor-aware caller that simply has no diff still gets the
    // composer's mandatory-floor-plus-justified set rather than the whole pool,
    // so absence of evidence never widens the angle set either.
    const bestEffortWithoutDiff = Boolean(!diff && plan && gateConfig.dynamicAngles);
    const recommendedAngles = bestEffortWithoutDiff ? (plan.angles ?? staticAngles) : staticAngles;
    const recommended = new Set(recommendedAngles);
    const skippedAngles = staticAngles.filter((a) => !recommended.has(a));
    return applySeamOverride(config, gate, diff, {
      recommendedAngles,
      skippedAngles,
      reasons: Object.fromEntries(
        skippedAngles.map((a) => [a, "Skipped: no diff is available to select on; the mandatory floor plus justified lenses were selected instead"]),
      ),
      dynamicAnglesActive: bestEffortWithoutDiff,
      addedAngles: [],
      addedReasons: {},
    }, seamFirstRound);
  }

  // Split into mandatory (always run) and candidate pool (dynamic selection)
  // staticAngles is already filtered by excludeAngles via resolveGateAngles
  const mandatory = new Set(gateConfig.mandatoryAngles);
  const candidatePool = staticAngles.filter(a => !mandatory.has(a));

  // Dynamic resolution
  const { analyzeDiff } = await import("../analysis/diff-analyzer.mjs");
  const analysis = analyzeDiff({
    nameStatusOutput: diff.nameStatusOutput,
    diffOutput: diff.diffOutput,
    rules: resolveClassifyRules(config),
  });

  const categories = [...new Set(analysis.t1?.changeCategories ?? [])];
  // File kinds present in the diff, to honor a consumer angle's `kinds`
  // binding. classifyFile is the same classifier the categories above derive
  // from, so this adds no new classification surface.
  const rules = resolveClassifyRules(config);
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
  // angles — fall back to the static pool (already excludeAngles-filtered),
  // mirroring selectFloorPlusJustifiedAngles and the composer, so the resolver
  // and the composer agree for the identical input. The whole pool is selected,
  // so nothing is skipped here; resolveGateAnglesDynamic still records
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

/**
 * Resolve one workflow config value, or its built-in default.
 * @param {DevLoopConfig} config
 * @param {"asyncStartMode"|"requireRetrospective"|"requireDraftFirst"|"devModeDefault"} key
 * @returns {string|boolean}
 */
export function resolveWorkflowConfig(config, key) {
  if (key === "asyncStartMode") {
    return config?.workflow?.asyncStartMode ?? DEFAULT_WORKFLOW_CONFIG.asyncStartMode;
  }

  if (key === "requireRetrospective") {
    return config?.workflow?.requireRetrospective ?? DEFAULT_WORKFLOW_CONFIG.requireRetrospective;
  }

  if (key === "requireDraftFirst") {
    return config?.workflow?.requireDraftFirst ?? DEFAULT_WORKFLOW_CONFIG.requireDraftFirst;
  }

  if (key === "devModeDefault") {
    return config?.workflow?.devModeDefault ?? DEFAULT_WORKFLOW_CONFIG.devModeDefault;
  }

  if (key === "stallDetection") {
    const configured = config?.workflow?.stallDetection;
    const def = DEFAULT_WORKFLOW_CONFIG.stallDetection;
    return {
      enabled: configured?.enabled ?? def.enabled,
      thresholdMinutes: configured?.thresholdMinutes ?? def.thresholdMinutes,
      laneThresholdMinutes: configured?.laneThresholdMinutes ?? def.laneThresholdMinutes,
    };
  }

  throw new Error(`Unknown workflow config key: ${key}`);
}

/** Missing refs are expected. A caller-imposed deadline stops the entire search. */
function tryGit(args, { cwd, env, timeout }) {
  try {
    return execFileSync("git", args, { cwd, env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    if (timeout && error.code === "ETIMEDOUT") throw error;
    return null;
  }
}

// Last-resort literal when git auto-detection resolves nothing (e.g. no git
// repo at cwd).
const AUTO_DETECT_BASE_BRANCH_FALLBACK = "main";

/**
 * Auto-detect the repo's default branch (bare name) at `cwd`: prefer the
 * remote's advertised default (`origin/HEAD`, works for any branch name), else
 * probe `main`/`master` as a remote-tracking or local ref, else fall back to
 * the literal "main". Every probe is best-effort; a missing/unreadable repo
 * degrades to the literal fallback rather than throwing.
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, timeout?: number }} options
 * @returns {string}
 */
function autoDetectDefaultBranch(options) {
  const originHead = tryGit(["rev-parse", "--abbrev-ref", "origin/HEAD"], options);
  if (originHead && originHead.startsWith("origin/")) {
    return originHead.slice("origin/".length);
  }
  for (const candidate of ["main", "master"]) {
    if (tryGit(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${candidate}`], options) !== null) return candidate;
    if (tryGit(["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`], options) !== null) return candidate;
  }
  return AUTO_DETECT_BASE_BRANCH_FALLBACK;
}

/**
 * Resolve the effective base/integration branch (bare name, never
 * `origin/`-prefixed) for worktree creation, PR targeting, and merge-base scope
 * `workflow.baseBranch` is the authoritative override; unset/malformed/
 * empty falls back to auto-detect (origin/HEAD, else main/master, else "main").
 * Throws on an explicit probe timeout. Callers own the `origin/` prefix (worktree creation prepends it;
 * gh/PR base passes the bare name through).
 *
 * @param {DevLoopConfig|null|undefined} config
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number }} [options]
 * @returns {string} bare branch name
 */
export function resolveBaseBranch(config, { cwd = process.cwd(), env, timeout } = {}) {
  const configured = config?.workflow?.baseBranch;
  if (typeof configured === "string" && configured.trim().length > 0) {
    // A prefix-only value (e.g. "origin/", "refs/heads/") normalizes to empty —
    // treat that as unset and fall through to auto-detect, never return "".
    const bare = normalizeToBareBranch(configured.trim());
    if (bare.length > 0) return bare;
  }
  return autoDetectDefaultBranch({ cwd, env, timeout });
}

/**
 * Reduce a configured base value to a BARE branch name. Callers prepend
 * `origin/` for remote refs, so a configured `origin/main` /
 * `refs/remotes/origin/main` / `refs/heads/main` must be stripped to `main`
 * first — otherwise the worktree base double-prefixes to `origin/origin/main`.
 * A branch name that merely contains a slash (e.g. `spike/vite`) is left intact.
 */
export function normalizeToBareBranch(value) {
  return value
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
}

/**
 * Resolve the worktree lifecycle config into `{ copyOnInit, linkOnInit }` (split
 * by each entry's `mode`), empty-array defaults when `worktree.entries` is
 * absent/empty. Paths are trimmed, repo-relative literals or globs expanded
 * against the main checkout at provision time (scripts/loop/provision-worktree.mjs).
 * @param {DevLoopConfig} config
 * @returns {{ copyOnInit: string[], linkOnInit: string[] }}
 */
export function resolveWorktreeConfig(config) {
  const entries = Array.isArray(config?.worktree?.entries) ? config.worktree.entries : [];
  const pathsForMode = (mode) =>
    entries
      .filter((e) => e && typeof e === "object" && e.mode === mode)
      .map((e) => (typeof e.path === "string" ? e.path.trim() : ""))
      .filter((p) => p.length > 0);
  return { copyOnInit: pathsForMode("copy"), linkOnInit: pathsForMode("link") };
}

/**
 * Default destructive-migration signal: SQL that drops or wipes data, matched
 * (case-insensitive, per line) against the migration STATUS OUTPUT. Only detects
 * destructive intent when the status output is itself SQL-bearing; against a
 * status output of migration ids/filenames it matches nothing and the guard is
 * inert, so such a project MUST override `uiReview.run.migrate.destructivePattern`
 * (or emit the SQL/marker from `statusCommand`).
 */
export const DEFAULT_DESTRUCTIVE_MIGRATION_PATTERN =
  "\\b(DROP\\s+(TABLE|COLUMN|DATABASE|SCHEMA)|TRUNCATE|DELETE\\s+FROM|ALTER\\s+TABLE\\s+.*\\bDROP\\b)";

/**
 * Resolve the ui-review provision+boot run recipe. Returns null when no
 * `uiReview.run.command` is declared — a stated stop reason (no app is ever
 * guessed). Numeric probe bounds fall back to defaults defensively for
 * programmatically-built config objects that bypass schema defaulting.
 *
 * @param {DevLoopConfig} config
 * @returns {null | { command: string, readyUrl: string, readyTimeoutMs: number,
 *   readyIntervalMs: number, cwd: string|null,
 *   migrate: null | { statusCommand: string, applyCommand: string, destructivePattern: string },
 *   rowTeardown: null | { deleteCommand: string } | { withWorktree: true } }}
 */
export function resolveUiReviewRunRecipe(config) {
  const run = config?.uiReview?.run;
  if (!run || typeof run.command !== "string" || run.command.trim().length === 0) return null;
  if (typeof run.readyUrl !== "string" || run.readyUrl.trim().length === 0) return null;
  const migrate = run.migrate
    ? {
        statusCommand: run.migrate.statusCommand,
        applyCommand: run.migrate.applyCommand,
        destructivePattern: run.migrate.destructivePattern ?? DEFAULT_DESTRUCTIVE_MIGRATION_PATTERN,
      }
    : null;
  const rowTeardown =
    run.rowTeardown && typeof run.rowTeardown.deleteCommand === "string" && run.rowTeardown.deleteCommand.trim().length > 0
      ? { deleteCommand: run.rowTeardown.deleteCommand.trim() }
      // deleteCommand wins on an invalid both-keys config, so rows are never claimed removed.
      : run.rowTeardown?.withWorktree === true ? { withWorktree: true } : null;
  return {
    command: run.command.trim(),
    readyUrl: run.readyUrl.trim(),
    readyTimeoutMs: Number.isInteger(run.readyTimeoutMs) ? run.readyTimeoutMs : 60000,
    readyIntervalMs: Number.isInteger(run.readyIntervalMs) ? run.readyIntervalMs : 1000,
    cwd: trimmedOrNull(run.cwd),
    migrate,
    rowTeardown,
  };
}

/**
 * Resolve the `extraTools` entries configured for a role; `[]` when none.
 * Single source for every consumer (launcher, headless entry).
 * @param {DevLoopConfig} config
 * @param {string} role
 * @returns {string[]}
 */
export function resolveRoleExtraTools(config, role) {
  const entries = config?.extraTools?.[role];
  return Array.isArray(entries) ? [...entries] : [];
}

/**
 * Resolve the `extraToolsGuidance` map (entry → guidance text); `{}` when none.
 * Single source for every consumer.
 * @param {DevLoopConfig} config
 * @returns {Record<string, string>}
 */
export function resolveExtraToolsGuidance(config) {
  const guidance = config?.extraToolsGuidance;
  return guidance && typeof guidance === "object" ? { ...guidance } : {};
}

/**
 * Resolve `postMerge.actions` from the merged config into normalized, runner-ready
 * action objects. `run`/`verify` are trimmed but otherwise passed through
 * VERBATIM (never rebuilt by concatenation) — the runner executes them exactly
 * as declared. Returns `[]` when `postMerge` is absent — a `.devloops` without
 * this family produces zero actions (and so zero hook commands).
 *
 * @param {DevLoopConfig} config
 * @returns {{ name: string, run: string, onlyIfChanged: string[]|null, verify: string|null,
 *   timeoutMs: number, verifyTimeoutMs: number, verifyIntervalMs: number }[]}
 */
export function resolvePostMergeActions(config) {
  const actions = config?.postMerge?.actions;
  if (!Array.isArray(actions)) return [];
  return actions
    .filter((a) => a && typeof a.name === "string" && a.name.trim().length > 0 && typeof a.run === "string" && a.run.trim().length > 0)
    .map((a) => ({
      name: a.name.trim(),
      run: a.run.trim(),
      onlyIfChanged: Array.isArray(a.onlyIfChanged)
        ? a.onlyIfChanged.filter((p) => typeof p === "string" && p.trim().length > 0).map((p) => p.trim())
        : null,
      verify: trimmedOrNull(a.verify),
      timeoutMs: Number.isInteger(a.timeoutMs) ? a.timeoutMs : POST_MERGE_ACTION_DEFAULT_TIMEOUT_MS,
      verifyTimeoutMs: Number.isInteger(a.verifyTimeoutMs) ? a.verifyTimeoutMs : POST_MERGE_VERIFY_DEFAULT_TIMEOUT_MS,
      verifyIntervalMs: Number.isInteger(a.verifyIntervalMs) ? a.verifyIntervalMs : POST_MERGE_VERIFY_DEFAULT_INTERVAL_MS,
    }));
}

/**
 * Default server-log exception signal for the drive stage's log tail. Matched
 * (case-insensitive, per line) against the tailed server-log text. This is a
 * HEURISTIC default tuned for common framework logs (a 5xx status, an
 * uncaught/unhandled marker, an exception/traceback). A project whose log format
 * these miss MUST override `uiReview.serverLogExceptionPattern` to match its own
 * server log — the default cannot detect what its log never prints.
 */
export const DEFAULT_SERVER_LOG_EXCEPTION_PATTERN =
  "\\b(5\\d{2}\\b|Internal Server Error|Unhandled|Uncaught|Traceback|Exception|FATAL|\\bERROR\\b)";

/**
 * Resolve the ui-review drive recipe (Stage 2). Returns null when no
 * `uiReview.login` is declared — a stated stop reason (it cannot authenticate,
 * so it drives nothing). The server-log exception pattern falls back to the
 * shipped heuristic default when a `serverLogPath` is set without one.
 *
 * @param {DevLoopConfig} config
 * @returns {null | { login: object, interstitials: object[], flows: object[],
 *   caps: object, serverLogPath: string|null, serverLogExceptionPattern: string }}
 */
export function resolveUiReviewDriveRecipe(config) {
  const ui = config?.uiReview;
  const login = ui?.login;
  if (!login || typeof login.loginUrl !== "string" || login.loginUrl.trim().length === 0) return null;
  if (typeof login.submitSelector !== "string" || login.submitSelector.trim().length === 0) return null;
  if (typeof login.successSelector !== "string" || login.successSelector.trim().length === 0) return null;
  const serverLogPath = trimmedOrNull(ui.serverLogPath);
  return {
    login: {
      loginUrl: login.loginUrl.trim(),
      usernameSelector: login.usernameSelector ?? null,
      usernameValue: login.usernameValue ?? null,
      passwordSelector: login.passwordSelector ?? null,
      passwordValue: login.passwordValue ?? null,
      submitSelector: login.submitSelector.trim(),
      successSelector: login.successSelector.trim(),
    },
    interstitials: Array.isArray(ui.interstitials)
      ? ui.interstitials.map((i) => ({ selector: i.selector }))
      : [],
    flows: Array.isArray(ui.flows) ? ui.flows : [],
    caps: ui.caps ?? {},
    light: ui.light ?? null,
    serverLogPath,
    serverLogExceptionPattern:
      typeof ui.serverLogExceptionPattern === "string" && ui.serverLogExceptionPattern.trim().length > 0
        ? ui.serverLogExceptionPattern.trim()
        : DEFAULT_SERVER_LOG_EXCEPTION_PATTERN,
  };
}

/**
 * Resolve the human-handoff config into a normalized
 * `{ enabled, candidatesFrom, assignees }`. Disabled with empty arrays when
 * `approval` is absent; when disabled (default) callers must not source or
 * assign anyone. Pairs with `autonomy.humanMergeOnly`.
 * @param {DevLoopConfig} config
 * @returns {{ enabled: boolean, candidatesFrom: ("codeowners"|"recent-committers")[], assignees: string[] }}
 */
export function resolveHumanHandoffConfig(config) {
  const hh = config?.approval;
  const enabled = hh?.enabled === true;
  const list = (v) =>
    Array.isArray(v)
      ? v.map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => s.length > 0)
      : [];
  const candidatesFrom = list(hh?.candidatesFrom).filter(
    (s) => s === "codeowners" || s === "recent-committers"
  );
  // Normalize assignees: strip a leading `@`, trim, and drop empties so an empty
  // login (e.g. config value of `"@"` or `""`) can never leak downstream into
  // `gh pr edit --add-assignee ""`.
  const assignees = list(hh?.assignees)
    .map((s) => s.replace(/^@/, "").trim())
    .filter((s) => s.length > 0);
  return {
    enabled,
    candidatesFrom: enabled ? candidatesFrom : [],
    assignees: enabled ? assignees : [],
  };
}

/**
 * Resolve the tracker provider registry key. Defaults to
 * `"github"` — the only built-in provider in v1 — when unset. Callers pass
 * this to `resolveTrackerAdapter` (`@dev-loops/core/tracker`).
 *
 * @param {DevLoopConfig} config
 * @returns {string}
 */
export function resolveTrackerProvider(config) {
  const raw = config?.tracker?.provider;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : "github";
}

/**
 * Resolve the effective tracker board identifier. `tracker.board` is the
 * canonical (and only) board config key.
 *
 * @param {DevLoopConfig} config
 * @returns {{ number?: number, title?: string } | null}
 */
export function resolveTrackerBoard(config) {
  if (isPlainObject(config?.tracker?.board)) return config.tracker.board;
  return null;
}
