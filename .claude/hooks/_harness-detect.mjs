// GENERATED from packages/core/src/loop/harness-detect.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/** Which CLI harness runs this process, read from its env. */

/**
 * Env var Claude Code sets in every tool/subagent shell it spawns.
 * Used as the harness signal — see `isClaudeHarness`.
 */
export const CLAUDE_HARNESS_MARKER = "CLAUDECODE";

/**
 * True when running under the Claude Code harness.
 *
 * Claude Code sets `CLAUDECODE=1` in the environment of every Bash tool and
 * subagent it spawns. This is the harness-detection seam used to relax
 * Pi-specific runtime contracts (e.g. the async-start contract) that do not
 * apply to Claude's execution model.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isClaudeHarness(env = process.env) {
  return env?.[CLAUDE_HARNESS_MARKER] === "1";
}

/** Resolve the active CLI harness without choosing a model for it. */
export function resolveRuntimeHarness(env = process.env) {
  if (isClaudeHarness(env)) return "claude";
  if (typeof env?.CODEX_THREAD_ID === "string" && env.CODEX_THREAD_ID.trim()) return "codex";
  return "pi";
}
