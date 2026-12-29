/** Read Pi and Claude Code session transcripts: find them, collect the files and parse the turns. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";

export type Count = number | null;
export interface Usage { input: Count; output: Count; cacheRead: Count; cacheWrite: Count; reasoning: Count; totalTokens: Count; cost: Count }
// Values that come from a transcript record are parsed JSON.
interface ToolCall { id: any; name: string; cwd: string | null }
export interface Turn {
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
export interface ParsedTranscript {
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

function toNonNegativeFiniteNumber(value: unknown): Count {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function isUsageBearing(turn: Turn) {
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

/** Build a turn from a Pi assistant usage envelope (`input`, `output`, `cacheRead`, `cacheWrite`). */
function buildPiTurn(data: any, msg: any, usage: any, currentAgent: any, segmentId: number, sessionCwd: string | null): Turn {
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
  return {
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
export function readClaudeMetaSidecar(filePath: string): { role: string | null; sessionName: string | null } {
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
            turns.push(buildPiTurn(data, msg, usage, currentAgent, segmentId, sessionCwd));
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
