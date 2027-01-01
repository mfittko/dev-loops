/** Aggregate the parsed turns of a session into the audit result: roles, usage and MCP calls. */
import path from "node:path";

import {
  canonicalRepositoryRoot,
  collectTranscriptFilesWithMetadata,
  isUsageBearing,
  parseTranscriptFile,
  readClaudeMetaSidecar,
  type Count,
  type ParsedTranscript,
  type Turn,
  type Usage,
} from "./session-reader.mts";

interface UsageAggregate { turns: number; values: Record<string, number>; reported: Record<string, number>; missing: Record<string, number> }
interface RoleUsage { calls: number; byTool: Record<string, number>; denied: Count; bySessionCwd: Record<"main" | "worktree" | "other", number> }

interface ModelUsage {
  turns: number;
  input: Count;
  output: Count;
  cacheRead: Count;
  cacheWrite: Count;
  totalTokens: Count;
  cost: Count;
  cacheHitRatio: Count;
  availability: ReturnType<typeof sessionAvailability>;
}

const MCP_TOOL_NAME = /^mcp__(.+?)__(.+)$/;

/**
 * Class a call cwd against the main checkout root: worktree, main or other.
 */
function classifyCwd(cwd: string | null, root: string): "main" | "worktree" | "other" {
  if (typeof cwd !== "string") return "other";
  if (cwd.startsWith(`${root}${path.sep}tmp${path.sep}worktrees${path.sep}`)) return "worktree";
  return cwd === root || cwd.startsWith(`${root}${path.sep}`) ? "main" : "other";
}

function incrementCount(map: Record<string, number>, key: string) {
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * Derive session role / category from file path, sessionInfo, and turns
 */
export function deriveSessionRole(filePath: string, parsed: { sessionInfo?: any; agent?: any }): string {
  if (parsed.sessionInfo?.name) {
    const name = parsed.sessionInfo.name;
    const match = name.match(/subagent-([a-zA-Z0-9_-]+)-[0-9a-f]{8}-/);
    if (match && match[1]) {
      return match[1];
    }
    // Check known roles
    for (const r of ["dev-loop", "review", "fixer", "judge", "developer", "quality", "docs", "refiner"]) {
      if (name.includes(r)) return r;
    }
    return name;
  }
  if (parsed.agent) return parsed.agent;
  const basename = path.basename(filePath);
  if (basename.includes("review")) return "review";
  if (basename.includes("fixer")) return "fixer";
  if (basename.includes("judge")) return "judge";
  if (basename.includes("developer")) return "developer";
  if (basename.includes("quality")) return "quality";
  if (basename.includes("docs")) return "docs";
  if (basename.includes("refiner")) return "refiner";
  return "coordinator";
}

const AGGREGATE_DIMENSIONS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;

function createUsageAggregate(): UsageAggregate {
  return {
    turns: 0,
    values: Object.fromEntries(AGGREGATE_DIMENSIONS.map((dimension) => [dimension, 0])),
    reported: Object.fromEntries(AGGREGATE_DIMENSIONS.map((dimension) => [dimension, 0])),
    missing: Object.fromEntries(AGGREGATE_DIMENSIONS.map((dimension) => [dimension, 0])),
  };
}

function addUsageToAggregate(aggregate: UsageAggregate, usage: Usage) {
  aggregate.turns += 1;
  for (const dimension of AGGREGATE_DIMENSIONS) {
    const value = usage[dimension];
    if (value === null) {
      aggregate.missing[dimension] += 1;
    } else {
      aggregate.values[dimension] += value;
      aggregate.reported[dimension] += 1;
    }
  }
}

function aggregateValue(aggregate: UsageAggregate, dimension: string): Count {
  return aggregate.reported[dimension] > 0 ? aggregate.values[dimension] : null;
}

function aggregateAvailability(aggregate: UsageAggregate, dimension: string): string {
  if (aggregate.reported[dimension] === 0) return "unavailable";
  return aggregate.missing[dimension] > 0 ? "partial" : "complete";
}

function aggregateCacheHitRatio(aggregate: UsageAggregate): Count {
  const input = aggregateValue(aggregate, "input");
  const cacheRead = aggregateValue(aggregate, "cacheRead");
  const cacheWrite = aggregateValue(aggregate, "cacheWrite") ?? 0;
  if (input === null || cacheRead === null || input + cacheRead + cacheWrite < 1) return null;
  return Number((cacheRead / (input + cacheRead + cacheWrite)).toFixed(4));
}

function aggregateCacheHitRatioAvailability(aggregate: UsageAggregate): string {
  if (aggregateCacheHitRatio(aggregate) === null) return "unavailable";
  return ["input", "cacheRead", "cacheWrite"].some(
    (dimension) => aggregateAvailability(aggregate, dimension) !== "complete",
  ) ? "partial" : "complete";
}

function roundCost(value: Count): Count {
  return value === null ? null : Number(value.toFixed(4));
}

function sessionAvailability(aggregate: UsageAggregate) {
  return {
    inputTokens: aggregateAvailability(aggregate, "input"),
    outputTokens: aggregateAvailability(aggregate, "output"),
    cacheReadTokens: aggregateAvailability(aggregate, "cacheRead"),
    cacheWriteTokens: aggregateAvailability(aggregate, "cacheWrite"),
    totalTokens: aggregateAvailability(aggregate, "totalTokens"),
    cacheHitRatio: aggregateCacheHitRatioAvailability(aggregate),
    estimatedCost: aggregateAvailability(aggregate, "cost"),
  };
}

function splitTurnsByAgentSegment(turns: Turn[]) {
  const groups: { segmentId: number; agent: any; turns: Turn[] }[] = [];
  for (const turn of turns) {
    const previous = groups.at(-1);
    if (!previous || previous.segmentId !== turn.segmentId || previous.agent !== turn.agent) {
      groups.push({ segmentId: turn.segmentId, agent: turn.agent, turns: [turn] });
    } else {
      previous.turns.push(turn);
    }
  }
  return groups;
}

/**
 * Audit an entire Pi or Claude Code session directory or file. Harness is auto-detected
 * per record from the usage envelope's field-naming shape unless `harness` overrides it.
 * `harness` is "auto", "pi" or "claude".
 */
export async function auditPiSession(targetPath: string, { harness = "auto" }: { harness?: string } = {}) {
  const { files } = collectTranscriptFilesWithMetadata(targetPath);
  if (files.length === 0) {
    throw new Error(`No .jsonl transcripts found in ${targetPath} (nor any .output transcripts)`);
  }

  const sessions = [];
  const mcpUsageByRole: Record<string, RoleUsage> = Object.create(null);
  const mainRoot = canonicalRepositoryRoot(process.cwd());
  const modelAggregates: Record<string, UsageAggregate> = Object.create(null);
  const overallAggregate = createUsageAggregate();
  const harnessesSeen = new Set<string>();
  const detectedOtherHarnesses = new Set<string>();

  const parsedByFile = new Map<string, ParsedTranscript>();
  for (const file of files) {
    parsedByFile.set(file, await parseTranscriptFile(file, { harness }));
  }

  // A resumed Claude session can replay prior history sharing one message.id + requestId
  // with an earlier file. Claude session/agent file names are random ids, so the plain
  // path-sorted `files` order used below to emit sessions is not chronological. Decide
  // which file keeps a shared dedupeKey by each file's earliest usage-turn timestamp
  // instead (path as tie-breaker), so a resumed file that happens to sort first doesn't
  // steal the original session's replayed turns. Pi turns never set dedupeKey, so this
  // only affects Claude attribution; the emitted session order stays path-sorted.
  function firstUsageTurnTimestamp(parsed: ParsedTranscript): number | null {
    for (const turn of parsed.turns) {
      if (!isUsageBearing(turn)) continue;
      const parsedTimestamp = typeof turn.timestamp === "string" ? Date.parse(turn.timestamp) : NaN;
      if (Number.isFinite(parsedTimestamp)) return parsedTimestamp;
    }
    return null;
  }
  const dedupeOrder = [...files].sort((a, b) => {
    // `!`: the loop above stores an entry for each file, here and below.
    const timestampA = firstUsageTurnTimestamp(parsedByFile.get(a)!);
    const timestampB = firstUsageTurnTimestamp(parsedByFile.get(b)!);
    if (timestampA !== null && timestampB !== null && timestampA !== timestampB) {
      return timestampA - timestampB;
    }
    if (timestampA !== null && timestampB === null) return -1;
    if (timestampA === null && timestampB !== null) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const winningFileForDedupeKey = new Map<string, string>();
  for (const file of dedupeOrder) {
    for (const turn of parsedByFile.get(file)!.turns) {
      if (turn.dedupeKey && !winningFileForDedupeKey.has(turn.dedupeKey)) {
        winningFileForDedupeKey.set(turn.dedupeKey, file);
      }
    }
  }

  let forkSnapshotsProcessed = 0;
  let retainedForkTurns = 0;
  let skippedInheritedForkTurns = 0;
  let unresolvedForkBoundaries = 0;
  let malformedLines = 0;
  let estimatedOutputMessages = 0;

  for (const file of files) {
    const parsed = parsedByFile.get(file)!;
    if (parsed.harness) harnessesSeen.add(parsed.harness);
    for (const other of parsed.detectedOtherHarnesses) detectedOtherHarnesses.add(other);
    const claudeMeta = parsed.harness === "claude" ? readClaudeMetaSidecar(file) : null;
    const usageTurns = parsed.turns.filter(isUsageBearing).filter((turn) => (
      !turn.dedupeKey || winningFileForDedupeKey.get(turn.dedupeKey) === file
    ));
    malformedLines += parsed.malformedLineCount;
    if (parsed.unresolvedForkBoundary) unresolvedForkBoundaries += 1;
    if (parsed.isForkSnapshot) {
      forkSnapshotsProcessed += 1;
      retainedForkTurns += usageTurns.length;
      skippedInheritedForkTurns += parsed.inheritedTurnCount;
    }
    if (usageTurns.length === 0) continue;

    for (const group of splitTurnsByAgentSegment(usageTurns)) {
      const sessionAggregate = createUsageAggregate();
      const modelsInSession = new Set();

      for (const turn of group.turns) {
        addUsageToAggregate(sessionAggregate, turn.usage);
        addUsageToAggregate(overallAggregate, turn.usage);
        if (turn.outputEstimated) estimatedOutputMessages += 1;
        modelsInSession.add(turn.model);

        if (!modelAggregates[turn.model]) {
          modelAggregates[turn.model] = createUsageAggregate();
        }
        addUsageToAggregate(modelAggregates[turn.model], turn.usage);
      }

      const promptTurns = group.turns.filter((turn) => (
        turn.promptTokens !== null && turn.promptTokens >= 1
      ));
      const firstTurn = promptTurns[0] ?? null;
      const lastTurn = promptTurns.at(-1) ?? null;
      const initialPromptTokens = firstTurn ? firstTurn.promptTokens : null;
      const finalPromptTokens = lastTurn ? lastTurn.promptTokens : null;
      // `!`: with a first prompt turn there is also a last one.
      const promptGrowthFactor = initialPromptTokens !== null && initialPromptTokens >= 1
        ? Number((finalPromptTokens! / initialPromptTokens).toFixed(2))
        : null;

      const dispatchBytes = new Map(group.turns.flatMap((turn) => (turn.dispatches ?? []).map((d): [unknown, number] => [d.id, d.bytes])));
      const dispatchTotal = [...dispatchBytes.values()].reduce((sum, bytes) => sum + bytes, 0);
      const role = claudeMeta?.role ?? deriveSessionRole(file, {
        sessionInfo: group.agent ? { name: group.agent } : null,
        agent: group.agent,
      });
      const toolCalls: { calls: number; byTool: Record<string, number>; denied: Count } = { calls: 0, byTool: {}, denied: null };
      const roleUsage = (mcpUsageByRole[role] ??= { calls: 0, byTool: {}, denied: null, bySessionCwd: { main: 0, worktree: 0, other: 0 } });
      for (const turn of group.turns) {
        const isClaude = turn.harness === "claude";
        if (isClaude && toolCalls.denied === null) toolCalls.denied = 0;
        if (isClaude && roleUsage.denied === null) roleUsage.denied = 0;
        for (const call of turn.toolCalls ?? []) {
          const denied = isClaude && call.id !== null && parsed.deniedToolUseIds.has(call.id);
          toolCalls.calls += 1;
          incrementCount(toolCalls.byTool, call.name);
          if (denied) toolCalls.denied! += 1; // `!`: a Claude turn set both `denied` counts to a number above.
          if (!MCP_TOOL_NAME.test(call.name)) continue;
          roleUsage.calls += 1;
          incrementCount(roleUsage.byTool, call.name);
          if (denied) roleUsage.denied! += 1;
          roleUsage.bySessionCwd[classifyCwd(call.cwd, mainRoot)] += 1;
        }
      }
      sessions.push({
        file: path.relative(process.cwd(), file),
        role,
        sessionName: claudeMeta?.sessionName ?? group.agent,
        models: Array.from(modelsInSession),
        turnCount: group.turns.length,
        inputTokens: aggregateValue(sessionAggregate, "input"),
        outputTokens: aggregateValue(sessionAggregate, "output"),
        cacheReadTokens: aggregateValue(sessionAggregate, "cacheRead"),
        cacheWriteTokens: aggregateValue(sessionAggregate, "cacheWrite"),
        totalTokens: aggregateValue(sessionAggregate, "totalTokens"),
        cost: roundCost(aggregateValue(sessionAggregate, "cost")),
        availability: sessionAvailability(sessionAggregate),
        toolCalls,
        snowball: {
          initialPromptTokens,
          finalPromptTokens,
          promptGrowthFactor,
          cacheHitRatio: aggregateCacheHitRatio(sessionAggregate),
        },
        agentDispatch: {
          count: dispatchBytes.size,
          promptBytes: dispatchTotal,
          bytesPerDispatch: dispatchBytes.size > 0 ? Math.round(dispatchTotal / dispatchBytes.size) : null,
        },
      });
    }
  }

  if (sessions.length === 0) {
    // A forced --harness mode can find zero turns while the other extractor would find
    // some (e.g. --harness pi against a Claude transcript); name the detected shape.
    const hint = harness !== "auto" && detectedOtherHarnesses.size > 0
      ? ` (detected ${[...detectedOtherHarnesses].sort().join(", ")}-shaped usage envelopes; try --harness auto)`
      : "";
    throw new Error(`No assistant turns with token usage found in ${targetPath}${hint}`);
  }

  const modelAggregation: Record<string, ModelUsage> = Object.create(null);
  for (const [model, aggregate] of Object.entries(modelAggregates)) {
    modelAggregation[model] = {
      turns: aggregate.turns,
      input: aggregateValue(aggregate, "input"),
      output: aggregateValue(aggregate, "output"),
      cacheRead: aggregateValue(aggregate, "cacheRead"),
      cacheWrite: aggregateValue(aggregate, "cacheWrite"),
      totalTokens: aggregateValue(aggregate, "totalTokens"),
      cost: roundCost(aggregateValue(aggregate, "cost")),
      cacheHitRatio: aggregateCacheHitRatio(aggregate),
      availability: sessionAvailability(aggregate),
    };
  }

  const resolvedHarness = harnessesSeen.size > 1 ? "mixed" : [...harnessesSeen][0] ?? "pi";

  return {
    ok: true,
    targetPath,
    harness: resolvedHarness,
    totalFilesExamined: files.length,
    forkSnapshotsProcessed,
    retainedForkTurns,
    skippedInheritedForkTurns,
    unresolvedForkBoundaries,
    malformedLines,
    activeSessionsCount: sessions.length,
    summary: {
      totalTurns: overallAggregate.turns,
      estimatedOutputMessages,
      inputTokens: aggregateValue(overallAggregate, "input"),
      outputTokens: aggregateValue(overallAggregate, "output"),
      cacheReadTokens: aggregateValue(overallAggregate, "cacheRead"),
      cacheWriteTokens: aggregateValue(overallAggregate, "cacheWrite"),
      totalTokens: aggregateValue(overallAggregate, "totalTokens"),
      cacheHitRatio: aggregateCacheHitRatio(overallAggregate),
      estimatedCost: roundCost(aggregateValue(overallAggregate, "cost")),
      availability: sessionAvailability(overallAggregate),
      malformedLines,
      unresolvedForkBoundaries,
    },
    byModel: modelAggregation,
    mcpUsageByRole: { ...mcpUsageByRole },
    sessions,
  };
}
