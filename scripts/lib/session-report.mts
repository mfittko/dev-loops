/** Format a session audit result as a Markdown summary. */
import type { auditPiSession } from "./audit-pi-session.mts";

function markPartial(value: string, availability?: string): string {
  return availability === "partial" ? `${value} (partial)` : value;
}

function formatTokenCount(value: number | null | undefined, availability?: string): string {
  const formatted = value === null || value === undefined
    ? "n/a"
    : String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return markPartial(formatted, availability);
}

function formatRatio(value: number | null | undefined, availability?: string): string {
  const formatted = value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
  return markPartial(formatted, availability);
}

function formatCost(value: number | null | undefined, availability?: string): string {
  const formatted = value === null || value === undefined ? "n/a" : `$${value.toFixed(4)}`;
  return markPartial(formatted, availability);
}

function escapeMarkdown(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g, (character) => `&#${character.charCodeAt(0)};`)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\/g, "&#92;")
    .replace(/`/g, "&#96;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/\(/g, "&#40;")
    .replace(/\)/g, "&#41;")
    .replace(/\|/g, "\\|")
    .replace(/\r\n?|\n/g, "<br>");
}

export function formatMarkdownSummary(auditResult: Awaited<ReturnType<typeof auditPiSession>>): string {
  const {
    summary,
    byModel,
    sessions,
    targetPath,
    forkSnapshotsProcessed = 0,
    retainedForkTurns = 0,
    skippedInheritedForkTurns = 0,
    unresolvedForkBoundaries = summary.unresolvedForkBoundaries ?? 0,
    malformedLines = summary.malformedLines ?? 0,
    harness = "pi",
  } = auditResult;

  const heading = harness === "claude"
    ? "Claude Code Session Token Audit"
    : harness === "mixed"
      ? "Session Token Audit"
      : "Pi Session Token Audit";

  const lines = [];
  lines.push(`## ${heading}`);
  lines.push("");
  lines.push(`- **Resolved Target**: \`${escapeMarkdown(targetPath ?? "unknown")}\``);
  lines.push(`- **Transcript Files Examined**: ${auditResult.totalFilesExamined ?? "unknown"}`);
  lines.push(`- **Total Turns**: ${summary.totalTurns}`);
  const totalMillions = summary.totalTokens === null || summary.totalTokens === undefined
    ? "n/a"
    : `${(summary.totalTokens / 1_000_000).toFixed(2)}M`;
  lines.push(`- **Total Tokens**: ${formatTokenCount(summary.totalTokens, summary.availability?.totalTokens)} (${totalMillions})`);
  lines.push(`- **Uncached Input**: ${formatTokenCount(summary.inputTokens, summary.availability?.inputTokens)} (excludes cache read and cache write; total prompt tokens = input + cache read + cache write)`);
  lines.push(`- **Cached Read**: ${formatTokenCount(summary.cacheReadTokens, summary.availability?.cacheReadTokens)}`);
  lines.push(`- **Cache Write**: ${formatTokenCount(summary.cacheWriteTokens, summary.availability?.cacheWriteTokens)}`);
  lines.push(`- **Output**: ${formatTokenCount(summary.outputTokens, summary.availability?.outputTokens)}`);
  lines.push(`- **Cache Hit Ratio**: ${formatRatio(summary.cacheHitRatio, summary.availability?.cacheHitRatio)} (cache read / (input + cache read + cache write))`);
  if (summary.estimatedOutputMessages > 0) {
    lines.push(`- **Estimated Output Messages**: ${summary.estimatedOutputMessages} (no final usage; output is the larger of the snapshot and content length / 4)`);
  }
  lines.push(`- **Estimated Cost**: ${formatCost(summary.estimatedCost, summary.availability?.estimatedCost)}`);
  lines.push(`- **Fork Snapshots**: ${forkSnapshotsProcessed} processed; ${retainedForkTurns} fork-own turns retained; ${skippedInheritedForkTurns} inherited turns excluded`);
  if (unresolvedForkBoundaries > 0) {
    lines.push(`- **Unresolved Fork Boundaries**: ${unresolvedForkBoundaries}; inherited replay could not be excluded and totals may be incomplete`);
  }
  if (malformedLines > 0) {
    lines.push(`- **Malformed Lines**: ${malformedLines} skipped while parsing; totals may be incomplete`);
  }
  lines.push("");

  lines.push("### Usage by Model");
  lines.push("");
  lines.push("| Model | Turns | Input | Cached Read | Output | Cache Ratio | Total Tokens | Cost |");
  lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
  for (const [model, data] of Object.entries(byModel)) {
    lines.push(
      `| \`${escapeMarkdown(model)}\` | ${data.turns} | ${formatTokenCount(data.input, data.availability?.inputTokens)} | ${formatTokenCount(data.cacheRead, data.availability?.cacheReadTokens)} | ${formatTokenCount(data.output, data.availability?.outputTokens)} | ${formatRatio(data.cacheHitRatio, data.availability?.cacheHitRatio)} | ${formatTokenCount(data.totalTokens, data.availability?.totalTokens)} | ${formatCost(data.cost, data.availability?.estimatedCost)} |`
    );
  }
  lines.push("");

  lines.push("### Session Breakdown & Context Snowballing");
  lines.push("");
  lines.push("| Role | Turns | Models | Total Tokens | Cache Write | Cache Ratio | Init Prompt | Final Prompt | Growth |");
  lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
  for (const s of sessions) {
    const modelsStr = s.models.map((model) => `\`${escapeMarkdown(model)}\``).join(", ");
    const growth = s.snowball.promptGrowthFactor === null ? "n/a" : `${s.snowball.promptGrowthFactor}x`;
    lines.push(
      `| **${escapeMarkdown(s.role)}** | ${s.turnCount} | ${modelsStr} | ${formatTokenCount(s.totalTokens, s.availability?.totalTokens)} | ${formatTokenCount(s.cacheWriteTokens, s.availability?.cacheWriteTokens)} | ${formatRatio(s.snowball.cacheHitRatio, s.availability?.cacheHitRatio)} | ${formatTokenCount(s.snowball.initialPromptTokens)} | ${formatTokenCount(s.snowball.finalPromptTokens)} | ${growth} |`
    );
  }
  lines.push("");

  lines.push("### MCP usage by role");
  lines.push("");
  lines.push("| Role | MCP calls | Denied | main | worktree | other | Tools |");
  lines.push("| :--- | :--- | :--- | :--- | :--- | :--- | :--- |");
  for (const [role, usage] of Object.entries(auditResult.mcpUsageByRole ?? {})) {
    const tools = Object.entries(usage.byTool)
      .sort(([nameA, countA], [nameB, countB]) => countB - countA || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0))
      .map(([name, count]) => `${escapeMarkdown(name)} x${count}`)
      .join(", ");
    const { main, worktree, other } = usage.bySessionCwd;
    lines.push(
      `| **${escapeMarkdown(role)}** | ${usage.calls} | ${usage.denied ?? "n/a"} | ${main} | ${worktree} | ${other} | ${tools} |`
    );
  }
  lines.push("");

  const warnings = [];
  for (const s of sessions) {
    const role = escapeMarkdown(s.role);
    if (s.turnCount > 100) {
      warnings.push(`- ⚠️ **High turn count**: Session \`${role}\` ran for ${s.turnCount} turns. Monolithic coordinators risk severe context snowballing.`);
    }
    if (s.snowball.promptGrowthFactor !== null && s.snowball.promptGrowthFactor > 15) {
      warnings.push(`- ⚠️ **Severe context growth**: Session \`${role}\` grew by ${s.snowball.promptGrowthFactor}x from initial prompt (${formatTokenCount(s.snowball.initialPromptTokens)} to ${formatTokenCount(s.snowball.finalPromptTokens)} tokens).`);
    }
    if (s.snowball.cacheHitRatio !== null && s.totalTokens !== null && s.snowball.cacheHitRatio < 0.70 && s.totalTokens >= 500_000) {
      warnings.push(`- ⚠️ **Low cache hit ratio**: Session \`${role}\` has ${formatRatio(s.snowball.cacheHitRatio)} cache hit ratio with >500k tokens.`);
    }
  }

  if (warnings.length > 0) {
    lines.push("### Snowball & Efficiency Warnings");
    lines.push("");
    lines.push(...warnings);
    lines.push("");
  }

  return lines.join("\n");
}
