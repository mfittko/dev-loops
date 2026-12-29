import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";

type Count = number | null;
interface Usage { input: Count; output: Count; cacheRead: Count; cacheWrite: Count; reasoning: Count; totalTokens: Count; cost: Count }
// Values that come from a transcript record are parsed JSON.
interface ToolCall { id: any; name: string; cwd: string | null }
interface Turn {
  timestamp: any;
  model: any;
  agent: any;
  segmentId: number;
  promptTokens: Count;
  harness: "claude" | "pi";
  toolCalls: ToolCall[];
  usage: Usage;
  dispatches?: { id: any; bytes: number }[];
  outputFinal?: boolean;
  outputEstimated?: boolean;
  contentChars?: number;
  dedupeKey?: string | null;
}
interface ClaudeTurn extends Turn { dispatches: { id: any; bytes: number }[]; outputFinal: boolean; contentChars: number }
interface ParsedTranscript {
  turns: Turn[];
  sessionInfo: any;
  agent: any;
  isForkSnapshot: boolean;
  inheritedTurnCount: number;
  unresolvedForkBoundary: boolean;
  malformedLineCount: number;
  deniedToolUseIds: Set<string>;
  harness: string | null;
  detectedOtherHarnesses: string[];
}
interface SessionCandidate { path: string | null; mtime: number }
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

function toNonNegativeFiniteNumber(value: unknown): Count {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function isUsageBearing(turn: Turn) {
  const { usage } = turn;
  return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens, usage.cost]
    .some((value) => typeof value === "number" && value > 0);
}

/**
 * Detect which harness produced a usage envelope from its field-naming shape:
 * Claude Code uses snake_case (`input_tokens`, ...); Pi uses camelCase (`input`, ...).
 */
function detectHarnessFromUsageShape(usage: unknown): "claude" | "pi" | null {
  if (!usage || typeof usage !== "object") return null;
  if (
    "input_tokens" in usage ||
    "output_tokens" in usage ||
    "cache_read_input_tokens" in usage ||
    "cache_creation_input_tokens" in usage
  ) {
    return "claude";
  }
  if ("input" in usage || "output" in usage || "cacheRead" in usage || "cacheWrite" in usage || "totalTokens" in usage) {
    return "pi";
  }
  return null;
}

const OUTPUT_SNIFF_BYTES = 64 * 1024;

/**
 * A background-task `.output` file may hold plain-text logs, or a single JSON value that
 * is not a transcript record at all (e.g. `{"ok":true}`, `42`, `null`). Only collect it
 * when its first non-empty line parses as a JSON object shaped like a transcript record
 * (a string `type`, or an object `message`); otherwise later plain-text lines would be
 * miscounted as malformed. Reads only a bounded prefix so a large non-transcript file
 * isn't read in full just to reject it.
 */
function looksLikeTranscriptOutputFile(filePath: string): boolean {
  let prefix: string;
  let prefixIsFull: boolean;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(OUTPUT_SNIFF_BYTES);
      const bytesRead = fs.readSync(fd, buffer, 0, OUTPUT_SNIFF_BYTES, 0);
      prefix = buffer.toString("utf8", 0, bytesRead);
      // Compare the byte count read, not the decoded string length: a multibyte UTF-8
      // character decodes to fewer UTF-16 code units than the bytes it occupies, so
      // prefix.length would under-report a fully-read buffer.
      prefixIsFull = bytesRead === OUTPUT_SNIFF_BYTES;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }

  const rawLines = prefix.split("\n");
  let firstLine: string | undefined;
  let firstLineTruncated = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    firstLine = trimmed;
    // The last raw line carries no trailing newline in this prefix; if the prefix filled
    // the sniff buffer, that line's own newline (if any) lies past the read window.
    firstLineTruncated = prefixIsFull && i === rawLines.length - 1;
    break;
  }
  if (!firstLine) return false;

  try {
    const parsed = JSON.parse(firstLine);
    if (!parsed || typeof parsed !== "object") return false;
    return typeof parsed.type === "string" || (parsed.message !== null && typeof parsed.message === "object");
  } catch {
    if (!firstLineTruncated) return false;
    // The first record exceeds the sniff window and can't be parsed whole; fall back to a
    // structural check on the truncated prefix so a large first record isn't skipped silently.
    return /^\{/.test(firstLine) && (/"type"\s*:/.test(firstLine) || /"message"\s*:/.test(firstLine));
  }
}

function findRepositoryRoot(startPath: string): string {
  let current = path.resolve(startPath);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(startPath);
    current = parent;
  }
}

export function canonicalRepositoryRoot(repositoryCwd: string): string {
  const repositoryRoot = findRepositoryRoot(repositoryCwd);
  const worktreeMarker = `${path.sep}tmp${path.sep}worktrees${path.sep}`;
  const markerIndex = repositoryRoot.indexOf(worktreeMarker);
  return markerIndex === -1 ? repositoryRoot : repositoryRoot.slice(0, markerIndex);
}

export function piSessionDirectoryPrefix(repositoryRoot: string): string {
  return `--${repositoryRoot.replace(/^[/\\]+/, "").split(path.sep).join("-")}--`;
}

function latestTranscriptMtime(directoryPath: string): number | null {
  let latestMtime: number | null = null;

  function walk(currentPath: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name === "subagent-artifacts") continue;
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const mtime = fs.statSync(fullPath).mtimeMs;
          latestMtime = latestMtime === null ? mtime : Math.max(latestMtime, mtime);
        } catch {
          // ignore stat errors
        }
      }
    }
  }

  walk(directoryPath);
  return latestMtime;
}

const NO_SESSION: SessionCandidate = { path: null, mtime: -Infinity };

function newestPiSession(sessionsBaseDir: string, repositoryCwd: string): SessionCandidate {
  const repositoryPrefix = piSessionDirectoryPrefix(canonicalRepositoryRoot(repositoryCwd));
  const worktreePrefix = `${repositoryPrefix.slice(0, -2)}-tmp-worktrees-`;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsBaseDir, { withFileTypes: true });
  } catch {
    return NO_SESSION;
  }
  const matchingDirs = entries
    .filter((entry) => entry.isDirectory() && (
      entry.name === repositoryPrefix ||
      (entry.name.startsWith(worktreePrefix) && entry.name.endsWith("--"))
    ))
    .map((entry) => path.join(sessionsBaseDir, entry.name));

  return newestSessionIn(matchingDirs);
}

// Among all matching dirs, find the session whose transcript was most recently modified.
function newestSessionIn(matchingDirs: string[]): SessionCandidate {
  let latestPath: string | null = null;
  let latestMtime = -Infinity;

  for (const dir of matchingDirs) {
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of dirEntries) {
      if (entry.name === "subagent-artifacts") continue;
      const fullPath = path.join(dir, entry.name);
      let candidatePath: string | null = null;
      let candidateMtime: number | null = null;

      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          candidateMtime = fs.statSync(fullPath).mtimeMs;
          const dirWithoutExt = fullPath.slice(0, -".jsonl".length);
          if (fs.existsSync(dirWithoutExt) && fs.statSync(dirWithoutExt).isDirectory()) {
            candidatePath = dirWithoutExt;
            const nestedMtime = latestTranscriptMtime(dirWithoutExt);
            if (nestedMtime !== null) candidateMtime = Math.max(candidateMtime, nestedMtime);
          } else {
            candidatePath = fullPath;
          }
        } catch {
          // ignore stat errors
        }
      } else if (entry.isDirectory()) {
        candidatePath = fullPath;
        candidateMtime = latestTranscriptMtime(fullPath);
      }

      if (candidatePath !== null && candidateMtime !== null && candidateMtime > latestMtime) {
        latestMtime = candidateMtime;
        latestPath = candidatePath;
      }
    }
  }

  return { path: latestPath, mtime: latestMtime };
}

/**
 * Find the most recently modified session for this repository across Pi sessions and
 * Claude Code project transcripts (`<claudeProjectsDir>/<repo-slug>`, worktree slugs included).
 */
export function findLatestSession(
  sessionsBaseDir: string = path.join(os.homedir(), ".pi", "agent", "sessions"),
  repositoryCwd: string = process.cwd(),
  claudeProjectsDir: string = path.join(os.homedir(), ".claude", "projects"),
): string | null {
  const slug = canonicalRepositoryRoot(repositoryCwd).replace(/[^a-zA-Z0-9]/g, "-");
  let claudeDirs: string[] = [];
  try {
    claudeDirs = fs.readdirSync(claudeProjectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === slug || entry.name.startsWith(`${slug}-tmp-worktrees-`)))
      .map((entry) => path.join(claudeProjectsDir, entry.name));
  } catch {
    // no Claude projects directory
  }
  const claude = newestSessionIn(claudeDirs);
  const pi = newestPiSession(sessionsBaseDir, repositoryCwd);
  return (claude.mtime > pi.mtime ? claude : pi).path;
}

/**
 * Collect all canonical session.jsonl files under the target path,
 * preferring true session.jsonl over mirrored/duplicated subagent-artifacts.
 */
export function collectTranscriptFilesWithMetadata(targetPath: string): { files: string[] } {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Path does not exist: ${targetPath}`);
  }

  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const matchingDirectory = targetPath.endsWith(".jsonl") && path.basename(targetPath) !== "session.jsonl"
      ? targetPath.slice(0, -".jsonl".length)
      : null;
    if (
      matchingDirectory !== null &&
      fs.existsSync(matchingDirectory) &&
      fs.statSync(matchingDirectory).isDirectory()
    ) {
      return collectTranscriptFilesWithMetadata(matchingDirectory);
    }
    return { files: [targetPath] };
  }

  const files: string[] = [];

  // Check if targetPath has a sibling or matching .jsonl (e.g. coordinator session alongside session subfolder)
  const matchingJsonl = `${targetPath}.jsonl`;
  if (fs.existsSync(matchingJsonl) && fs.statSync(matchingJsonl).isFile()) {
    files.push(matchingJsonl);
  }

  function walk(current: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      if (e.isFile() && e.name.endsWith(".jsonl")) {
        files.push(full);
        continue;
      }
      if (e.isFile() && e.name.endsWith(".output")) {
        if (looksLikeTranscriptOutputFile(full)) files.push(full);
        continue;
      }
      // Claude Code task directories hold `.output` symlinks to `agent-<id>.jsonl`
      // transcripts. Dirent.isFile() is false for a symlink, so follow it via stat.
      if (e.isSymbolicLink() && (e.name.endsWith(".jsonl") || e.name.endsWith(".output"))) {
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(full);
        } catch {
          continue; // broken symlink
        }
        if (!targetStat.isFile()) continue;
        // A `.output` symlink whose realpath is itself a `.jsonl` transcript is a known
        // transcript shape regardless of its content sniff; only sniff a `.output`
        // symlink pointing at a non-`.jsonl` target.
        const realPath = resolveClaudeTranscriptRealPath(full);
        if (e.name.endsWith(".output") && !realPath.endsWith(".jsonl") && !looksLikeTranscriptOutputFile(full)) continue;
        files.push(full);
      }
    }
  }

  walk(targetPath);

  const rawList = Array.from(new Set(files));

  // If there are true session.jsonl files, deduplicate mirrored subagent artifacts.
  const hasRealSessions = rawList.some((f) => path.basename(f) === "session.jsonl");
  const withoutArtifacts = hasRealSessions
    ? rawList.filter((f) => !f.includes(`${path.sep}subagent-artifacts${path.sep}`))
    : rawList;

  // A `.output` symlink and the `agent-<id>.jsonl` file it points at can both surface
  // during the walk; dedupe by realpath so the transcript is only audited once. Sort
  // first so the survivor doesn't depend on filesystem-dependent readdir order, and
  // prefer the canonical (non-symlink) path among duplicates so the choice is stable
  // regardless of naming.
  const seenRealPaths = new Map<string, { file: string; isCanonical: boolean }>();
  for (const file of [...withoutArtifacts].sort()) {
    let realPath: string;
    try {
      realPath = fs.realpathSync(file);
    } catch {
      realPath = file;
    }
    const isCanonical = file === realPath;
    const existing = seenRealPaths.get(realPath);
    if (!existing || (isCanonical && !existing.isCanonical)) {
      seenRealPaths.set(realPath, { file, isCanonical });
    }
  }
  const dedupedByRealPath = [...seenRealPaths.values()].map(({ file }) => file);

  // Fork snapshots remain in the audit. parseTranscriptFile removes their inherited
  // replay prefix while retaining the fork's own continuation.
  return { files: dedupedByRealPath.sort() };
}

function extractToolCalls(msg: any, blockType: string, cwd: unknown): ToolCall[] {
  return (Array.isArray(msg.content) ? msg.content : [])
    .filter((block: any) => block?.type === blockType && typeof block.name === "string")
    .map((block: any) => ({ id: block.id ?? null, name: block.name, cwd: typeof cwd === "string" ? cwd : null }));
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

function claudeContentChars(msg: any): number {
  let chars = 0;
  for (const block of Array.isArray(msg.content) ? msg.content : []) {
    if (block?.type === "text") chars += String(block.text ?? "").length;
    else if (block?.type === "thinking") chars += String(block.thinking ?? "").length;
    else if (block?.type === "tool_use") chars += JSON.stringify(block.input ?? {}).length;
  }
  return chars;
}

function setTurnOutput(turn: Turn, output: number) {
  const u = turn.usage;
  u.output = output;
  // Recompute from components so a null-output snapshot merges to the same total in either order.
  // `!`: every() above the sum proves that the three parts are numbers.
  u.totalTokens = [u.input, u.cacheRead, u.cacheWrite].every((v) => v !== null) ? u.input! + output + u.cacheRead! + u.cacheWrite! : null;
}

/**
 * Merge two records sharing one message.id (`prev` appeared first). A final record wins over
 * snapshots in any order. Snapshots alone keep the largest snapshot output and sum content chars.
 */
function mergeClaudeRecords(prev: ClaudeTurn, next: ClaudeTurn): ClaudeTurn {
  const base = prev.outputFinal && !next.outputFinal ? prev : next;
  const other = base === prev ? next : prev;
  // One record per content block: keep every record's dispatches and tool calls, in file order.
  base.dispatches = [...prev.dispatches, ...next.dispatches];
  base.toolCalls = [...prev.toolCalls, ...next.toolCalls];
  base.contentChars = prev.contentChars + next.contentChars;
  if (!base.outputFinal && other.usage.output !== null && (base.usage.output === null || other.usage.output > base.usage.output)) {
    setTurnOutput(base, other.usage.output);
  }
  return base;
}

/** Snapshot-only Claude messages: output is at least 1 token per 4 content characters. */
function estimateSnapshotOutputs(turns: Turn[]) {
  for (const turn of turns) {
    if (turn.harness !== "claude" || turn.outputFinal || turn.promptTokens === null) continue;
    turn.outputEstimated = true;
    // `!`: each Claude turn comes from buildClaudeTurn, which sets contentChars.
    setTurnOutput(turn, Math.max(turn.usage.output ?? 0, Math.ceil(turn.contentChars! / 4)));
  }
}

/**
 * Build a turn from a Claude Code assistant usage envelope
 * (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`).
 * Prompt size includes cache-creation tokens, per the issue's stated Claude definition.
 */
function buildClaudeTurn(data: any, msg: any, usage: any, currentAgent: any, segmentId: number): ClaudeTurn {
  const input = toNonNegativeFiniteNumber(usage.input_tokens);
  const output = toNonNegativeFiniteNumber(usage.output_tokens);
  const cacheRead = toNonNegativeFiniteNumber(usage.cache_read_input_tokens);
  const cacheWrite = toNonNegativeFiniteNumber(usage.cache_creation_input_tokens);
  // `!`: in both sums, every() proves that the parts are numbers.
  const componentTotal = [input, output, cacheRead, cacheWrite].every((value) => value !== null)
    ? input! + output! + cacheRead! + cacheWrite!
    : null;
  const promptTokens = [input, cacheRead, cacheWrite].every((value) => value !== null)
    ? input! + cacheRead! + cacheWrite!
    : null;
  const messageId = typeof msg.id === "string" ? msg.id : null;
  const requestId = typeof data.requestId === "string" ? data.requestId : null;
  return {
    timestamp: data.timestamp || msg.timestamp || null,
    model: msg.model || data.model || "unknown",
    agent: data.agent || currentAgent || null,
    segmentId,
    promptTokens,
    // Coordinator output bytes per reviewer dispatch (ADR 0106): the prompt of each
    // Agent/Task tool_use whose subagent_type is review (bare or plugin-prefixed).
    dispatches: (Array.isArray(msg.content) ? msg.content : [])
      .filter((block: any) => block?.type === "tool_use" && /^(Agent|Task)$/.test(block.name) && /(^|:)review$/.test(String(block.input?.subagent_type ?? "")))
      .map((block: any) => ({ id: block.id, bytes: Buffer.byteLength(String(block.input?.prompt ?? "")) })),
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning: null,
      totalTokens: componentTotal,
      cost: null, // Claude transcripts carry no cost; list-price estimation is out of scope.
    },
    harness: "claude",
    // A non-null stop_reason marks the message's final usage; earlier records are streaming snapshots.
    outputFinal: msg.stop_reason !== null && msg.stop_reason !== undefined,
    contentChars: claudeContentChars(msg),
    toolCalls: extractToolCalls(msg, "tool_use", data.cwd),
    // Cross-file identity for a resumed session's replayed history (see the audit-wide
    // dedupe Set in auditPiSession). Pi turns never set this.
    dedupeKey: messageId !== null ? `${messageId}:${requestId ?? ""}` : null,
  };
}

function resolveClaudeTranscriptRealPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function resolveClaudeMetaSidecarPath(resolvedPath: string): string {
  const base = path.basename(resolvedPath).replace(/\.(jsonl|output)$/, "");
  return path.join(path.dirname(resolvedPath), `${base}.meta.json`);
}

/**
 * Read the `agent-<id>.meta.json` sidecar of a Claude subagent transcript (resolving
 * symlinks first, since task dirs hold `.output` symlinks to the real transcript). A
 * meta-less `agent-<id>.jsonl` transcript is still a subagent invocation (its sidecar
 * just wasn't persisted), so it defaults to role "subagent" rather than falling through
 * to deriveSessionRole's generic "coordinator" bucket, which is reserved for
 * main-session Claude transcripts (`<uuid>.jsonl`).
 */
function readClaudeMetaSidecar(filePath: string): { role: string | null; sessionName: string | null } {
  const resolvedPath = resolveClaudeTranscriptRealPath(filePath);
  const metaPath = resolveClaudeMetaSidecarPath(resolvedPath);
  const isAgentTranscript = /^agent-.+\.jsonl$/.test(path.basename(resolvedPath));
  try {
    const data = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const agentType = typeof data.agentType === "string" && data.agentType ? data.agentType : null;
    return {
      role: agentType ?? (isAgentTranscript ? "subagent" : null),
      sessionName: typeof data.description === "string" && data.description ? data.description : null,
    };
  } catch {
    return { role: isAgentTranscript ? "subagent" : null, sessionName: null };
  }
}

/**
 * Parse assistant usage entries from a single jsonl file. Auto-detects Pi vs Claude Code
 * harness per record from the usage envelope's field-naming shape unless `harness` overrides it.
 * `harness` is "auto", "pi" or "claude".
 */
export async function parseTranscriptFile(filePath: string, { harness = "auto" }: { harness?: string } = {}): Promise<ParsedTranscript> {
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    return {
      turns: [],
      sessionInfo: null,
      agent: null,
      isForkSnapshot: false,
      inheritedTurnCount: 0,
      unresolvedForkBoundary: false,
      malformedLineCount: 0,
      deniedToolUseIds: new Set(),
      harness: null,
      detectedOtherHarnesses: [],
    };
  }

  let turns: Turn[] = [];
  let sessionInfo: any = null;
  let currentAgent: any = null;
  let segmentId = 0;
  let isForkSnapshot = false;
  let sessionHeaderSeen = false;
  let forkCreatedAt: number | null = null;
  let forkBoundarySeen = false;
  let inheritedTurnCount = 0;
  let malformedLineCount = 0;
  let sessionCwd: string | null = null;
  const deniedToolUseIds = new Set<string>();
  // Claude Code logs one record per content block; consecutive or interleaved records
  // sharing one message.id are one API call. Track each id's turn by index (in first-
  // appearance order) so a later record for the same id overwrites in place instead of
  // being appended, which would double-count interleaved ids (A, B, A).
  let claudeTurnIndexById = new Map<string, number>();
  // Per-file record shapes seen (finding: report "mixed" when a file contains both).
  const fileHarnessesSeen = new Set<string>();
  // Record shapes seen that don't match a forced (non-"auto") --harness, so a zero-turn
  // result can hint at the shape that was actually present.
  const detectedOtherHarnesses = new Set<string>();

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const data = JSON.parse(trimmed);

      // Pi marks a genuine fork on this transcript's own session header. A plain
      // run-0 transcript may contain many session_info records and is not a fork.
      if (data.type === "session" && !sessionHeaderSeen) {
        sessionHeaderSeen = true;
        if (typeof data.cwd === "string") sessionCwd = data.cwd;
        isForkSnapshot = typeof data.parentSession === "string" && data.parentSession.length > 0;
        if (isForkSnapshot) {
          const parsedTimestamp = Date.parse(data.timestamp);
          forkCreatedAt = Number.isFinite(parsedTimestamp) ? parsedTimestamp : null;
        }
      }

      if (data.type === "session_info" && data.name) {
        segmentId += 1;
        // A fork replays its parent's prefix verbatim. The first marker at or after
        // the fork header's creation time starts the fork's own continuation.
        const sessionInfoTimestamp = Date.parse(data.timestamp);
        if (
          isForkSnapshot &&
          !forkBoundarySeen &&
          forkCreatedAt !== null &&
          Number.isFinite(sessionInfoTimestamp) &&
          sessionInfoTimestamp >= forkCreatedAt
        ) {
          inheritedTurnCount = turns.filter(isUsageBearing).length;
          turns = [];
          claudeTurnIndexById = new Map();
          forkBoundarySeen = true;
        }
        sessionInfo = data;
        currentAgent = data.name;
      }

      // Claude denial marker: a user record with toolDenialKind names the call by tool_use_id.
      if (data.type === "user" && typeof data.toolDenialKind === "string" && data.toolDenialKind) {
        for (const block of Array.isArray(data.message?.content) ? data.message.content : []) {
          if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
            deniedToolUseIds.add(block.tool_use_id);
          }
        }
      }

      const isAssistant =
        (data.type === "message" && data.message?.role === "assistant") ||
        (data.type === "assistant" && data.message?.role === "assistant") ||
        data.role === "assistant";

      if (isAssistant) {
        const msg = data.message || data;
        const usage = msg.usage || data.usage;
        if (usage) {
          const detectedHarness = detectHarnessFromUsageShape(usage);
          if (harness !== "auto" && detectedHarness !== null && detectedHarness !== harness) {
            detectedOtherHarnesses.add(detectedHarness);
          }
          const effectiveHarness = harness === "auto" ? (detectedHarness ?? "pi") : harness;
          fileHarnessesSeen.add(effectiveHarness);

          if (effectiveHarness === "claude") {
            const claudeTurn = buildClaudeTurn(data, msg, usage, currentAgent, segmentId);
            // Records sharing a message.id merge into one turn, in first-appearance order;
            // the final record's usage (non-null stop_reason) wins over snapshots in any order.
            // A record without an id is pushed directly (see the class comment).
            const messageId = typeof msg.id === "string" ? msg.id : null;
            if (messageId === null) {
              turns.push(claudeTurn);
            } else if (claudeTurnIndexById.has(messageId)) {
              const index = claudeTurnIndexById.get(messageId)!; // `!`: has() is true.
              // cast: the map holds the positions of Claude turns only.
              turns[index] = mergeClaudeRecords(turns[index] as ClaudeTurn, claudeTurn);
            } else {
              claudeTurnIndexById.set(messageId, turns.length);
              turns.push(claudeTurn);
            }
          } else {
            const input = toNonNegativeFiniteNumber(usage.input);
            const output = toNonNegativeFiniteNumber(usage.output);
            const cacheRead = toNonNegativeFiniteNumber(usage.cacheRead);
            const cacheWrite = toNonNegativeFiniteNumber(usage.cacheWrite);
            const explicitTotal = toNonNegativeFiniteNumber(usage.totalTokens);
            // `!`: every() proves that the parts are numbers.
            const componentTotal = [input, output, cacheRead, cacheWrite].every((value) => value !== null)
              ? input! + output! + cacheRead! + cacheWrite!
              : null;
            const promptTokens = input !== null && cacheRead !== null ? input + cacheRead : null;
            turns.push({
              timestamp: data.timestamp || msg.timestamp || null,
              model: msg.model || data.model || "unknown",
              agent: data.agent || currentAgent || null,
              segmentId,
              promptTokens,
              harness: "pi",
              toolCalls: extractToolCalls(msg, "toolCall", sessionCwd),
              usage: {
                input,
                output,
                cacheRead,
                cacheWrite,
                reasoning: toNonNegativeFiniteNumber(usage.reasoning),
                totalTokens: componentTotal ?? explicitTotal,
                cost: toNonNegativeFiniteNumber(usage.cost?.total ?? usage.cost),
              },
            });
          }
        }
      }
    } catch {
      malformedLineCount += 1;
    }
  }

  estimateSnapshotOutputs(turns);
  // A file can carry both Pi- and Claude-shaped usage envelopes under auto-detection
  // (e.g. a mixed-content collection); report "mixed" rather than picking the last one.
  const fileHarness = fileHarnessesSeen.size > 1 ? "mixed" : [...fileHarnessesSeen][0] ?? null;

  return {
    turns,
    sessionInfo,
    agent: currentAgent,
    isForkSnapshot,
    inheritedTurnCount,
    unresolvedForkBoundary: isForkSnapshot && !forkBoundarySeen,
    malformedLineCount,
    deniedToolUseIds,
    harness: fileHarness,
    detectedOtherHarnesses: [...detectedOtherHarnesses],
  };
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

/**
 * Format audit result as a Markdown summary table.
 */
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
