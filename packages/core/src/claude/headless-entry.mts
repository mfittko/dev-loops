/**
 * Headless dev-loop entry helpers for Claude Code (#775).
 *
 * Builds a non-interactive `claude -p` invocation that runs the dev-loop, with the CA2 run id
 * propagated into the spawned process's environment via `runContextEnv`. That propagation is
 * what lets the #773 PreToolUse write-guard recognize the headless session as the dev-loop
 * subagent context (completing the CA2→CA4 wiring for the headless path). The repo's
 * `.claude/settings.json` hooks apply automatically to the spawned session.
 *
 * Builds the command/args/env and spawns no process: the actual spawn lives in the entry script
 * (scripts/claude/headless-dev-loop.mjs), which is the only part that needs `claude` on PATH.
 * It does read files: the agent sources (`agents/<role>.agent.md`) and the MCP config files.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveRoleExtraTools, resolveExtraToolsGuidance, EXTRA_TOOLS_ROLES } from "../config/config.mts";
import { runContextEnv } from "../loop/run-context.mjs";
import { splitFrontmatter, transformAgent } from "./asset-generation.mts";

/** Default Claude CLI binary name. */
export const DEFAULT_CLAUDE_BIN = "claude";

interface ExtraToolsDetect {
  /** Where to detect session MCP servers; defaults to `repoRoot`. */
  projectRoot?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

interface AgentOverride {
  description: string;
  prompt: string;
  tools: string[];
  model?: string;
}

type DevLoopsConfig = Parameters<typeof resolveExtraToolsGuidance>[0];

function readJson(file: string): any {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

const serverNames = (servers: unknown) => (servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : []);

/**
 * Names of the MCP servers that the launched session loads from its config files: user and local
 * scope in `<config>/.claude.json`, project scope in `<repoRoot>/.mcp.json`. Servers listed in the
 * local `disabledMcpServers` are removed. A missing or malformed file contributes nothing. No
 * process is spawned; plugin, managed, connector and `--mcp-config` servers are not seen.
 */
export function detectSessionMcpServers({ repoRoot, homeDir, env = process.env }: { repoRoot: string; homeDir?: string; env?: Record<string, string | undefined> }): Set<string> {
  const configDir = env.CLAUDE_CONFIG_DIR || homeDir || env.HOME || os.homedir();
  repoRoot = path.resolve(repoRoot);
  const claudeJson = readJson(path.join(configDir, ".claude.json"));
  const local = claudeJson.projects?.[repoRoot] ?? {};
  const servers = new Set<string>([
    ...serverNames(claudeJson.mcpServers),
    ...serverNames(local.mcpServers),
    ...serverNames(readJson(path.join(repoRoot, ".mcp.json")).mcpServers),
  ]);
  for (const name of Array.isArray(local.disabledMcpServers) ? local.disabledMcpServers : []) servers.delete(name);
  return servers;
}

const GUIDANCE_FRAME = "## Session MCP tool guidance\n\nApply a line only when tools named `mcp__<server>__*` for that server are in your tool list.\n";

function renderGuidance(extra: string[], guidance: Record<string, string>, detectedServers: Set<string>) {
  // Claude Code maps characters outside [A-Za-z0-9_-] in a server name to `_` in tool names.
  const toolServers = new Set([...detectedServers].map((name) => String(name).replace(/[^A-Za-z0-9_-]/g, "_")));
  const lines = extra
    .filter((entry) => Object.hasOwn(guidance, entry) && toolServers.has(entry.split("__")[1]))
    .map((entry) => `- \`${entry}\`: ${guidance[entry]}`);
  return lines.length === 0 ? "" : `\n\n${GUIDANCE_FRAME}\n${lines.join("\n")}`;
}

/**
 * Render the session-scoped `claude --agents` overrides for roles with `extraTools`.
 * Each override is the shipped role (via `transformAgent`) with the configured entries
 * appended, deduplicated, after the mapped built-in tools. Roles without entries are absent.
 *
 * `repoRoot` holds `agents/<role>.agent.md`; `detectedServers` are the detected
 * MCP server names, which gate `extraToolsGuidance` only.
 */
export function buildAgentOverrides(config: DevLoopsConfig, repoRoot: string, detectedServers: Set<string> = new Set()) {
  const guidance = resolveExtraToolsGuidance(config);
  const overrides: Record<string, AgentOverride> = {};
  for (const role of EXTRA_TOOLS_ROLES) {
    const extra = resolveRoleExtraTools(config, role);
    if (extra.length === 0) continue;
    const source = `agents/${role}.agent.md`;
    const raw = fs.readFileSync(path.join(repoRoot, source), "utf8");
    const { frontmatter, body } = splitFrontmatter(transformAgent({ source, raw, config }), source);
    const builtIn = String(frontmatter.tools ?? "").split(/[\s,]+/).filter(Boolean);
    overrides[role] = {
      description: String(frontmatter.description ?? ""),
      prompt: body.trim() + renderGuidance(extra, guidance, detectedServers),
      tools: [...new Set([...builtIn, ...extra])],
      ...(frontmatter.model ? { model: String(frontmatter.model) } : {}),
    };
  }
  return overrides;
}

/**
 * Claude args and env that deliver `extraTools`; empty when no role has entries.
 * `--allowedTools=<entries>` is one token because the option is variadic and would swallow a following positional.
 *
 * `repoRoot` holds `agents/<role>.agent.md`.
 */
export function buildExtraToolsLaunch(config: DevLoopsConfig, repoRoot: string, { projectRoot = repoRoot, homeDir, env }: ExtraToolsDetect = {}): { args: string[]; env: Record<string, string> } {
  const detected = Object.keys(resolveExtraToolsGuidance(config)).length > 0
    ? detectSessionMcpServers({ repoRoot: projectRoot, homeDir, env })
    : new Set<string>();
  const overrides = buildAgentOverrides(config, repoRoot, detected);
  const roles = Object.keys(overrides);
  if (roles.length === 0) return { args: [], env: {} };
  const entries = [...new Set(roles.flatMap((role) => overrides[role].tools.filter((tool) => tool.startsWith("mcp__"))))];
  return {
    args: ["--agents", JSON.stringify(overrides), `--allowedTools=${entries.join(",")}`],
    env: { DEVLOOPS_AGENT_OVERRIDES: roles.join(",") },
  };
}

/** Build the headless dev-loop prompt for a target. */
export function buildDevLoopPrompt({ issue, pr }: { issue?: number | string | null; pr?: number | string | null } = {}): string {
  if (issue != null && `${issue}`.trim() && pr != null && `${pr}`.trim()) {
    throw new TypeError("buildDevLoopPrompt: provide at most one target (issue or pr), not both");
  }
  if (issue != null && `${issue}`.trim()) {
    return `Run the dev-loop for issue #${issue}. Use the /dev-loop skill; routing resolves the rest.`;
  }
  if (pr != null && `${pr}`.trim()) {
    return `Run the dev-loop for PR #${pr}. Use the /dev-loop skill; routing resolves the rest.`;
  }
  return "Run the dev-loop. Use the /dev-loop skill; routing resolves the current state.";
}

// A stale value inherited from a parent session must not outlive a launch that renders no roles.
function withoutAgentOverrides(baseEnv: Record<string, string | undefined>) {
  const { DEVLOOPS_AGENT_OVERRIDES: _stale, ...rest } = baseEnv;
  return rest;
}

/**
 * Build a non-interactive `claude -p` invocation for the dev-loop.
 *
 * `prompt` is the headless prompt (see buildDevLoopPrompt), `runId` the dev-loop
 * run id to propagate (see ensureRunId), `extraArgs` follow `-p <prompt>`, and
 * `extraTools`, when set, adds the `extraTools` --agents/--allowedTools args and env.
 */
export function buildHeadlessClaudeInvocation({ prompt, runId, claudeBin = DEFAULT_CLAUDE_BIN, extraArgs = [], baseEnv = process.env, extraTools }: {
  prompt: string;
  runId: string;
  claudeBin?: string;
  extraArgs?: string[];
  baseEnv?: Record<string, string | undefined>;
  extraTools?: { config: DevLoopsConfig; repoRoot: string; projectRoot?: string };
}): { command: string; args: string[]; env: Record<string, string | undefined> } {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new TypeError("buildHeadlessClaudeInvocation: prompt must be a non-empty string");
  }
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new TypeError("buildHeadlessClaudeInvocation: runId must be a non-empty string");
  }
  if (typeof claudeBin !== "string" || claudeBin.trim().length === 0) {
    throw new TypeError("buildHeadlessClaudeInvocation: claudeBin must be a non-empty string");
  }
  if (!Array.isArray(extraArgs)) {
    throw new TypeError("buildHeadlessClaudeInvocation: extraArgs must be an array");
  }
  const launch = extraTools ? buildExtraToolsLaunch(extraTools.config, extraTools.repoRoot, { projectRoot: extraTools.projectRoot, env: baseEnv }) : { args: [], env: {} };
  return {
    command: claudeBin,
    args: ["-p", prompt, ...launch.args, ...extraArgs],
    env: { ...withoutAgentOverrides(baseEnv), ...runContextEnv(runId), ...launch.env },
  };
}

/**
 * Build the interactive `claude` invocation for `dev-loops-run cli/index.mjs loop claude-launch`.
 * With no `extraTools` entry the argv is the passthrough args only and no env is added.
 *
 * `repoRoot` holds `agents/<role>.agent.md`; `projectRoot` is the consuming
 * project's root, for MCP server detection (default `repoRoot`).
 */
export function buildClaudeLaunch({ config, repoRoot, projectRoot, passthroughArgs = [], claudeBin = DEFAULT_CLAUDE_BIN, baseEnv = process.env }: {
  config: DevLoopsConfig;
  repoRoot: string;
  projectRoot?: string;
  passthroughArgs?: string[];
  claudeBin?: string;
  baseEnv?: Record<string, string | undefined>;
}): { command: string; args: string[]; env: Record<string, string | undefined> } {
  const launch = buildExtraToolsLaunch(config, repoRoot, { projectRoot, env: baseEnv });
  return { command: claudeBin, args: [...launch.args, ...passthroughArgs], env: { ...withoutAgentOverrides(baseEnv), ...launch.env } };
}
