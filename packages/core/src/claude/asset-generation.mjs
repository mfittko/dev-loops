/**
 * Generate Claude Code assets (.claude/agents/*.md, .claude/skills/<name>/SKILL.md) from the
 * canonical Pi sources (agents/*.agent.md, skills/**\/SKILL.md), which remain the single
 * source of truth. These are pure transforms (no file IO) so they are deterministic and
 * unit-testable; the orchestration/IO lives in scripts/claude/generate-claude-assets.mjs.
 *
 * Pi→Claude tool-name mapping (confirmed against Claude Code docs):
 *   read→Read, search→Grep+Glob, execute→Bash, bash→Bash, edit→Edit, write→Write,
 *   agent→Agent, subagent→Agent, todo→TodoWrite, review_loop→Agent (the review subagent).
 * Frontmatter *tool lists* are rewritten, and bodies are copied through `stripPiOnlyBlocks`:
 * `<!-- pi-only -->`…`<!-- /pi-only -->` sections are removed for the Claude output so
 * Pi-runtime-specific prose (e.g. `tools: [subagent]`/`maxSubagentDepth` assertions, the
 * `contact_supervisor`/`pi-intercom` bug guidance) doesn't contradict the Claude assets. The
 * source stays Pi-complete; general `subagent` prose is preserved (Claude has subagents too).
 *
 * Frontmatter handling:
 * - Agents keep name/description/tools (comma-separated, per Claude's agent format) and drop
 *   Pi-only fields that have no faithful Claude agent equivalent: argument-hint,
 *   systemPromptMode, inheritProjectContext, inheritSkills, maxSubagentDepth, user-invocable.
 *   (Subagents are never user-invocable in Claude; maxSubagentDepth/inherit* are Pi
 *   async-dispatch concerns. The user entrypoint under Claude is the dev-loop *skill*.)
 * - Skills keep name/description/allowed-tools (space-separated) and preserve `user-invocable`
 *   (Claude honors it 1:1 — `user-invocable: false` hides the skill from the `/` menu). The
 *   Pi-specific `compatibility` text is dropped (no Claude field). Whole-file skill exclusion is
 *   applied by `collectGeneratedAssets` in scripts/claude/generate-claude-assets.mjs before these
 *   transforms run; this is distinct from `<!-- pi-only -->` blocks, which remove only marked body
 *   sections.
 */

import { parse as parseYaml } from "yaml";

import { resolveRoleModel } from "../config/config.mjs";

/** Pi→Claude tool-name map. A Pi name may expand to multiple Claude tools (search→Grep,Glob). */
export const TOOL_NAME_MAP = Object.freeze({
  read: ["Read"],
  search: ["Grep", "Glob"],
  execute: ["Bash"],
  bash: ["Bash"],
  edit: ["Edit"],
  write: ["Write"],
  agent: ["Agent"],
  subagent: ["Agent"],
  todo: ["TodoWrite"],
  review_loop: ["Agent"],
});

const GENERATED_NOTE = (source) =>
  `<!-- GENERATED from ${source} by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->`;

/**
 * Strip Pi-runtime-only prose blocks from a body for the Claude output.
 *
 * The canonical sources stay Pi-complete; sections that are Pi-runtime-specific and misleading
 * under Claude (e.g. `tools: [subagent]`/`maxSubagentDepth` assertions that contradict the
 * mapped Claude frontmatter, or the `contact_supervisor`/`pi-intercom` Pi-bug guidance) are
 * wrapped in the source with `<!-- pi-only -->` … `<!-- /pi-only -->` and removed here. Resulting
 * blank-line runs are collapsed so the stripped body stays clean. `subagent` prose in general is
 * NOT stripped — Claude has subagents too.
 *
 * @param {string} body
 * @returns {string}
 */
export function stripPiOnlyBlocks(body) {
  const s = String(body);
  // True no-op when there are no markers — must NOT touch blank-line runs in marker-free
  // bodies (they may carry intentional spacing; collapsing them would drift the committed tree).
  if (!s.includes("<!-- pi-only -->")) {
    return s;
  }
  // Markers must not nest; pairs are matched non-greedily. After removing the block(s), collapse
  // any run of 3+ newlines in this (marker-bearing) body to a single blank line — this tidies the
  // gaps left by removal; marker-free bodies are returned untouched above, so their intentional
  // blank runs are never affected.
  return s
    .replace(/[ \t]*<!-- pi-only -->[\s\S]*?<!-- \/pi-only -->[ \t]*\n?/g, "")
    .replace(/\n{3,}/g, "\n\n");
}

/**
 * Rewrite the Pi package-local CLI invocation into the Claude launcher form.
 * The Pi runtime sources invoke the CLI as `node <dev-loops-package-root>/cli/index.mjs`
 * (resolves unambiguously from the installed package). The Claude plugin does NOT bundle `cli/`,
 * so for the generated tree those tokens become `dev-loops-run cli/index.mjs`. The launcher
 * resolves a live dev-loops checkout first and otherwise the plugin's pinned installed package
 * (`.claude/package.json`), so the generator stays repository-agnostic. The Pi-only
 * package-root resolution note is removed separately by `stripPiOnlyBlocks`.
 *
 * @param {string} body
 * @returns {string}
 */
export function rewriteCliInvocation(body) {
  return String(body)
    .split("node <dev-loops-package-root>/cli/index.mjs").join("dev-loops-run cli/index.mjs")
    .split("node <dev-loops-package-root>/scripts/").join("dev-loops-run scripts/")
    // Only `<dir>/<file>` paths map to repo-root `scripts/<dir>/`; a top-level token is a skill-local
    // script (e.g. skills/dev-loop/scripts/post-gate-verdict-fallback.mjs) the launcher cannot resolve.
    .replace(/node <resolved-skill-scripts>\/(?=[^/\s`]+\/)/g, "dev-loops-run scripts/")
    // A source link `agents/<name>.agent.md` names the generated `.claude/agents/<name>.md` in the mirror.
    .replace(/(agents\/[a-z0-9-]+)\.agent\.md(?=[)#])/g, "$1.md");
}

/**
 * Rewrite repo-root `../docs/…` *inline* markdown links `](../docs/…)` in a generated *command* or
 * *agent* body so they resolve from the generated file's deeper location. Only the inline `](…)`
 * link form is rewritten (reference-style `[label]: …` and HTML `<a href>` links are left as-is) —
 * command/agent bodies only use inline links, so that is the sole form that occurs. Source
 * commands/agents live at `commands/<name>.command.md` / `agents/<name>.agent.md`, so `../docs/x`
 * resolves to repo-root `docs/x`; the generated wrapper lives one level deeper at
 * `.claude/commands/<name>.md` / `.claude/agents/<name>.md`, where `../docs/x` would wrongly resolve
 * to `.claude/docs/x` (there is no such dir). Repo-root `docs/` is NOT mirrored into `.claude/`, so
 * the link must gain one `../` to reach repo-root: `../docs/x` → `../../docs/x`. Both trees sit one
 * level under `.claude/`, so the same single-level shift applies to each.
 *
 * Scoped to `../docs/` on purpose. Other `../…` links point at subtrees the generator mirrors under
 * `.claude/` (e.g. `../skills/docs/x` → the bundled `.claude/skills/docs/x`), whose relative depth
 * is preserved verbatim — shifting those would break them. Skills need no rewrite at all for the
 * same reason (their `../docs/x` targets the bundled `.claude/skills/docs/x`).
 *
 * @param {string} body
 * @returns {string}
 */
export function rewriteGeneratedRepoDocLinks(body) {
  return String(body).replace(/(\]\(<?)(\.\.\/docs\/)/g, "$1../$2");
}

/**
 * Name of the resolver launcher committed at `.claude/bin/dev-loops-run`. It self-locates a
 * source checkout by walking up from `process.cwd()` (the first candidate the main-worktree trust
 * rule of ADR 3920 honors), else by walking up from the launcher's own real binary location, else
 * falls back to the plugin's auto-installed `dev-loops` package, and hard-stops (never falls back
 * to raw `gh`) when none resolve.
 */
export const WRAPPER_LAUNCHER = "dev-loops-run";

/**
 * CLI namespaces the routed `dev-loops <ns> <sub>` form recognizes — the real top-level keys of
 * `SUBCOMMAND_ROUTES` in `cli/index.mjs` (locked by
 * `test/contracts/claude-no-bare-invocation.test.mjs`'s recurrence guard, which reads those keys
 * directly). `release` and `security` are NOT CLI namespaces (no such routes exist); `issue` and
 * `inspect` are and were previously missing here, which left e.g. `dev-loops issue edit …` bare
 * and unrouted in the generated tree.
 */
export const WRAPPER_NS = "gate|loop|pr|decision|issue|queue|project|inspect|refine";

/**
 * Regex source (no flags) matching a bare `node scripts/<dir>/…/<file>.mjs` invocation, at ANY
 * subdirectory depth (one-or-more `dir/` segments), not just one subdirectory level, so a
 * nested wrapper is caught too. The `node`→`scripts/` gap matches ANY whitespace (`\s+`),
 * including a source line-wrap (`node` at a line end, `scripts/…mjs` beginning the next), so a
 * prose-wrapped invocation is routed and the guard test that shares this source catches it too —
 * a single-space-only pattern silently left wrapped invocations bare and passed the guard falsely.
 * The `.mjs` path anchor keeps false positives impossible. Capture group 1 is the matched
 * `scripts/…mjs` path. Exported so the no-bare-invocation guard test can build the identical regex
 * rather than re-deriving it (single source of truth).
 */
export const BARE_NODE_SCRIPTS_SOURCE = String.raw`\bnode\s+(scripts\/(?:[a-z0-9-]+\/)+[A-Za-z0-9._-]+\.mjs)`;

/**
 * Regex source (no flags) matching a bare, unrouted `dev-loops <namespace> <sub>` invocation.
 * Requires an immediate lowercase-starting subcommand (lookahead) so prose (`dev-loops gate.`,
 * `dev-loops gate — …`, `` `dev-loops queue` ``) never match; real invocations render as
 * `dev-loops-run cli/index.mjs <namespace> <sub>` (ADR 0118). Exported so the no-bare-invocation guard test can build the identical
 * regex from the same `WRAPPER_NS` rather than re-deriving it (single source of truth).
 */
export const BARE_DEV_LOOPS_NS_SOURCE = String.raw`\bdev-loops\s+(${WRAPPER_NS})\s+(?=[a-z])`;

/**
 * Route real wrapper invocations in a generated body through the resolver launcher so a
 * plugin-only install (no `scripts/`, no `node_modules`) still resolves every wrapper.
 * Two disjoint forms; args are preserved byte-for-byte:
 *   node scripts/<dir>/<file>.mjs …  → <launcher> scripts/<dir>/<file>.mjs …
 *   dev-loops <namespace> <sub> …    → <launcher> cli/index.mjs <namespace> <sub> …
 * The namespace form requires an immediate lowercase-starting subcommand (lookahead), so prose
 * (`dev-loops gate.`, `dev-loops gate — …`, `` `dev-loops queue` ``) are never touched.
 * Namespace invocations render as `dev-loops-run cli/index.mjs <namespace> <sub>` (ADR 0118). Idempotent: the rewritten output never
 * re-matches (the launcher name is followed by a path/`cli/index.mjs`, not `scripts/` or a bare
 * namespace token).
 * @param {string} body
 * @param {string} [launcher]
 * @returns {string}
 */
export function rewriteWrapperInvocation(body, launcher = WRAPPER_LAUNCHER) {
  return String(body)
    .replace(new RegExp(BARE_NODE_SCRIPTS_SOURCE, "g"), `${launcher} $1`)
    .replace(new RegExp(BARE_DEV_LOOPS_NS_SOURCE, "g"), `${launcher} cli/index.mjs $1 `);
}

/**
 * Map a single Pi tool name to its Claude tool name(s).
 * @param {string} name
 * @returns {string[]} Claude tool names (empty if unknown).
 */
export function mapTool(name) {
  return TOOL_NAME_MAP[String(name).trim()] ?? [];
}

/**
 * Map a list of Pi tool names to deduped Claude tool names, preserving first-seen order.
 * @param {string[]} tools
 * @returns {string[]}
 */
export function mapTools(tools) {
  const out = [];
  for (const tool of tools ?? []) {
    for (const mapped of mapTool(tool)) {
      if (!out.includes(mapped)) {
        out.push(mapped);
      }
    }
  }
  return out;
}

/**
 * Split a source markdown file into its parsed frontmatter and verbatim body.
 * @param {string} raw
 * @returns {{ frontmatter: Record<string, unknown>, body: string }}
 */
export function splitFrontmatter(raw, source) {
  const where = source ? ` (${source})` : "";
  const match = String(raw).match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`source file is missing a leading YAML frontmatter block${where}`);
  }
  let frontmatter;
  try {
    frontmatter = parseYaml(match[1]) ?? {};
  } catch (error) {
    throw new Error(`failed to parse YAML frontmatter${where}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { frontmatter, body: match[2] };
}

/** Normalize a Pi `tools` value (YAML list) into a string[] of names. */
function normalizeToolList(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === "string") {
    return value.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Transform a canonical `agents/*.agent.md` into a Claude `.claude/agents/*.md` document.
 *
 * Stamps the model-tier policy into `model:` frontmatter: the agent's role (its
 * `name`) is resolved via `resolveRoleModel(config, { role, harness: "claude" })`;
 * a concrete model is written, `inherit`/null omits the field. `config` defaults
 * to `{}` so the committed tree bakes the zero-config built-in policy; pass a
 * loaded config to tune the generated tree per repo. A Claude-only `claudeModel`
 * frontmatter key is the fallback when the resolver returns inherit, so a role
 * without a tier does not inherit its dispatcher's model and config still wins.
 * @param {{ source: string, raw: string, config?: object }} input
 * @returns {string} Full generated file content.
 */
export function transformAgent({ source, raw, config = {} }) {
  const { frontmatter, body: rawBody } = splitFrontmatter(raw, source);
  const body = rewriteWrapperInvocation(rewriteGeneratedRepoDocLinks(rewriteCliInvocation(stripPiOnlyBlocks(rawBody))));
  const tools = mapTools(normalizeToolList(frontmatter.tools));
  const model = resolveRoleModel(config, { role: String(frontmatter.name ?? ""), harness: "claude" }) ?? frontmatter.claudeModel;

  const lines = ["---"];
  lines.push(`name: ${JSON.stringify(String(frontmatter.name ?? ""))}`);
  if (frontmatter.description != null) {
    lines.push(`description: ${JSON.stringify(String(frontmatter.description))}`);
  }
  if (tools.length > 0) {
    lines.push(`tools: ${tools.join(", ")}`);
  }
  if (model != null) {
    // Quote the stamped model id: resolveRoleModel can return any operator-provided
    // id, and a value with YAML-significant chars would break frontmatter parsing.
    // JSON string literals are valid YAML double-quoted scalars.
    lines.push(`model: ${JSON.stringify(model)}`);
  }
  // ponytail: scalar-only passthrough; nested object/array values inside `experimental` are dropped because Claude Code defines only scalar keys there.
  const experimental = frontmatter.experimental;
  if (experimental && typeof experimental === "object" && !Array.isArray(experimental)) {
    const entries = Object.entries(experimental).filter(([, value]) => value == null || typeof value !== "object");
    if (entries.length > 0) {
      lines.push("experimental:");
      for (const [key, value] of entries) {
        lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
      }
    }
  }
  lines.push("---");
  lines.push(GENERATED_NOTE(source));
  lines.push("");
  return `${lines.join("\n")}\n${body}`;
}

/**
 * Transform a canonical `commands/<name>.command.md` into a Claude `.claude/commands/<name>.md`
 * slash command. Commands are thin wrappers over the public dev-loop contract: the body
 * is a prompt (with `$ARGUMENTS`) that invokes the existing entrypoint, so there is NO routing
 * logic here. Frontmatter keeps Claude's command fields (`description`, `argument-hint`); the body
 * is passed through `stripPiOnlyBlocks` + `rewriteCliInvocation` like agents/skills.
 * @param {{ source: string, raw: string }} input
 * @returns {string} Full generated file content.
 */
export function transformCommand({ source, raw }) {
  const { frontmatter, body: rawBody } = splitFrontmatter(raw, source);
  const body = rewriteWrapperInvocation(rewriteGeneratedRepoDocLinks(rewriteCliInvocation(stripPiOnlyBlocks(rawBody))));

  const lines = ["---"];
  if (frontmatter.description != null) {
    lines.push(`description: ${JSON.stringify(String(frontmatter.description))}`);
  }
  if (frontmatter["argument-hint"] != null) {
    lines.push(`argument-hint: ${JSON.stringify(String(frontmatter["argument-hint"]))}`);
  }
  lines.push("---");
  lines.push(GENERATED_NOTE(source));
  lines.push("");
  return `${lines.join("\n")}\n${body}`;
}

/**
 * Check whether a skill should be excluded from Claude asset generation.
 * Supports:
 * - `claude-sync: false`
 * - `harness: pi` (or `harness: ["pi"]`)
 * - `pi-only: true`
 *
 * @param {Record<string, unknown> | undefined} frontmatter
 * @returns {boolean}
 */
export function isSkillExcludedFromClaude(frontmatter) {
  if (!frontmatter || typeof frontmatter !== "object") {
    return false;
  }
  const claudeSync = frontmatter["claude-sync"];
  if (claudeSync === false || (typeof claudeSync === "string" && claudeSync.trim().toLowerCase() === "false")) {
    return true;
  }
  const piOnly = frontmatter["pi-only"];
  if (piOnly === true || (typeof piOnly === "string" && piOnly.trim().toLowerCase() === "true")) {
    return true;
  }
  const harness = frontmatter.harness;
  if (typeof harness === "string" && harness.trim().toLowerCase() === "pi") {
    return true;
  }
  if (Array.isArray(harness) && harness.length === 1 && String(harness[0]).trim().toLowerCase() === "pi") {
    return true;
  }
  return false;
}

/**
 * Transform a canonical `skills/<name>/SKILL.md` into a Claude `.claude/skills/<name>/SKILL.md`.
 * @param {{ source: string, raw: string }} input
 * @returns {string} Full generated file content.
 */
export function transformSkill({ source, raw }) {
  const { frontmatter, body: rawBody } = splitFrontmatter(raw, source);
  const body = rewriteWrapperInvocation(rewriteCliInvocation(stripPiOnlyBlocks(rawBody)));
  const tools = mapTools(normalizeToolList(frontmatter["allowed-tools"]));

  const lines = ["---"];
  lines.push(`name: ${JSON.stringify(String(frontmatter.name ?? ""))}`);
  if (frontmatter.description != null) {
    lines.push(`description: ${JSON.stringify(String(frontmatter.description))}`);
  }
  if (tools.length > 0) {
    lines.push(`allowed-tools: ${tools.join(" ")}`);
  }
  // user-invocable maps 1:1 — Claude honors `user-invocable: false` (hides from the / menu).
  if (typeof frontmatter["user-invocable"] === "boolean") {
    lines.push(`user-invocable: ${frontmatter["user-invocable"]}`);
  }
  lines.push("---");
  lines.push(GENERATED_NOTE(source));
  lines.push("");
  return `${lines.join("\n")}\n${body}`;
}
