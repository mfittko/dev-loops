/**
 * Append-only JSONL log of every `gh` call and every HTTP request of the Octokit
 * client. One line per call, shared by all dev-loops instances through the main
 * checkout's `tmp/`. A `gh` line records the subcommand and its `--json` field
 * list, and `status` is the exit code (0 is success). A request line records
 * method and route, and `status` is the HTTP status, or null when no answer
 * arrived. No line holds bodies or responses. A logging failure never fails or
 * alters the call.
 */
import { execFile, execFileSync, spawn, type ChildProcess, type ExecFileOptions, type ExecFileSyncOptions, type SpawnOptions } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { withSecondaryLimitBackoff } from "./gh.ts";
import { ghExecFileSync, takeGhSlot } from "./gh-throttle.ts";
import { gitEnvNoDirOverrides } from "./git-env.ts";

export const GH_CALL_LOG_ENV = "DEVLOOPS_GH_CALL_LOG";
const GIT_TIMEOUT_MS = 5000;
export const RATE_LIMIT_PATTERN = /rate limit|was submitted too quickly/i;
// `gh` implements these command groups on GraphQL; `pr diff` is a REST call.
const GRAPHQL_GROUPS = new Set(["pr", "issue", "project", "repo", "release"]);

const mainCheckoutByCwd = new Map<string, string | null>();

// The first `git worktree list` path that has a commit hash (a bare repository line has none). Same rule as parseMainWorktreePath.
function mainWorktreePath(listing: string) {
  for (const line of listing.split("\n")) {
    const trimmed = line.trim();
    const shaAt = trimmed.search(/\s[0-9a-f]{7,64}\b/iu);
    if (shaAt !== -1) return trimmed.slice(0, shaAt).trim();
  }
  return null;
}

/**
 * Log path: absolute env override (trimmed; blank or relative is ignored),
 * else `<main checkout>/tmp/gh-calls.jsonl`. Returns null when no main checkout resolves and no absolute override is set.
 */
export function resolveGhCallLogPath(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string | null {
  const override = String(env[GH_CALL_LOG_ENV] ?? "").trim();
  if (override && path.isAbsolute(override)) return override;
  let mainCheckout = mainCheckoutByCwd.get(cwd);
  if (mainCheckout === undefined) {
    try {
      const listing = execFileSync("git", ["worktree", "list"], { cwd, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GIT_TIMEOUT_MS });
      mainCheckout = mainWorktreePath(listing);
    } catch { mainCheckout = null; /* not a git checkout */ }
    mainCheckoutByCwd.set(cwd, mainCheckout);
  }
  if (mainCheckout === null) return null;
  return path.join(mainCheckout, "tmp", "gh-calls.jsonl");
}

/** Classify a `gh` argv as `graphql` or `rest`. */
export function classifyGhCall(args: string[]): "graphql" | "rest" {
  if (args[0] === "api") return args[1] === "graphql" ? "graphql" : "rest";
  if (args[0] === "pr" && args[1] === "diff") return "rest";
  return GRAPHQL_GROUPS.has(args[0]) ? "graphql" : "rest";
}

const PR_PATH = /\/(?:pulls|issues)\/(\d+)(?:\/|$)/u;
const FIELD_FLAGS = new Set(["-F", "-f", "--field", "--raw-field"]);
// `gh api` flags that take a separate value token; that value is never the endpoint.
const API_VALUE_FLAGS = new Set([...FIELD_FLAGS, "-H", "--header", "--jq", "-q", "-X", "--method", "--input", "-t", "--template", "--hostname", "--cache", "-p", "--preview"]);

/** PR number from the argv shape of each command kind; only the number is kept, never other values. */
function extractPr(args: string[]) {
  let found: string | null = null;
  if (args[0] === "api" && args[1] === "graphql") {
    args.forEach((arg, i) => {
      const m = FIELD_FLAGS.has(args[i - 1]) ? /^(?:pr|number)=(\d+)$/u.exec(arg) : null;
      if (m) found = m[1];
    });
  } else if (args[0] === "api") {
    // Match only the endpoint positional: flag values (bodies, jq filters) can contain `/issues/<n>/`.
    const endpoint = args.slice(1).find((a, i, rest) => !a.startsWith("-") && !API_VALUE_FLAGS.has(rest[i - 1]));
    found = endpoint === undefined ? null : PR_PATH.exec(endpoint)?.[1] ?? null;
  } else if (args[0] === "pr") {
    found = args.slice(2).find((a, i, rest) => /^\d+$/u.test(a) && !(rest[i - 1] ?? "").startsWith("-")) ?? null;
  }
  return found === null ? null : Number(found);
}

function describeGhCall(args: string[]) {
  const words: string[] = [];
  for (const arg of args.slice(0, 3)) {
    if (arg.startsWith("-") || /^\d+$/u.test(arg)) break;
    words.push(arg);
  }
  const jsonAt = args.indexOf("--json");
  const fields = jsonAt >= 0 && args[jsonAt + 1] ? ` --json ${args[jsonAt + 1]}` : "";
  return { subcommand: `${words.join(" ")}${fields}`, pr: extractPr(args) };
}

export interface GhCallOutcome {
  durationMs?: number;
  status?: number;
  stderr?: string | Uint8Array | null;
  script?: string;
  logPath?: string;
}

/** Append one record. Swallows every error: logging must never affect the `gh` call. */
export function recordGhCall(args: string[], { durationMs, status, stderr = "", script = process.argv[1], logPath }: GhCallOutcome = {}): void {
  try {
    const { subcommand, pr } = describeGhCall(args);
    const record = {
      timestamp: new Date().toISOString(),
      script: script ? path.basename(script) : null,
      pr,
      kind: classifyGhCall(args),
      subcommand,
      durationMs,
      status,
      rateLimited: stderr === null ? (status === 0 ? false : null) : status !== 0 && RATE_LIMIT_PATTERN.test(String(stderr)),
    };
    appendRecord(logPath ?? resolveGhCallLogPath(), record);
  } catch { /* swallow */ }
}

function appendRecord(file: string | null, record: object) {
  if (file === null) return;
  mkdirSync(path.dirname(file), { recursive: true });
  // One appendFileSync per line: O_APPEND keeps concurrent writers' lines whole.
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}

/** The line of one HTTP request: method and route stand in place of the gh arguments; origin and query are dropped. `status` is the HTTP status, or null when no answer arrived. */
export function recordGhRequest(
  { method, url, pr, durationMs, status, rateLimited }: { method: string; url: string; pr?: unknown; durationMs: number; status: number | null; rateLimited: boolean },
  { cwd, env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  try {
    const route = url.replace(/^https?:\/\/[^/]+/u, "").replace(/\?.*$/su, "");
    // A next page of a list is a full URL without parameters, so its number comes from the path.
    const number = Number(pr ?? PR_PATH.exec(route)?.[1]);
    const script = process.argv[1];
    appendRecord(resolveGhCallLogPath(cwd, env), {
      timestamp: new Date().toISOString(),
      script: script ? path.basename(script) : null,
      pr: Number.isInteger(number) && number > 0 ? number : null,
      kind: route.endsWith("/graphql") ? "graphql" : "rest",
      subcommand: `${method} ${route}`,
      durationMs,
      status,
      rateLimited,
    });
  } catch { /* logging must never affect the request */ }
}

// The spawn itself: one `execFileSync("gh")` per attempt, recorded with its own outcome.
function recordedExecFileSync(command: string, args: string[], options?: ExecFileSyncOptions) {
  const started = Date.now();
  try {
    const out = execFileSync(command, args, options);
    recordGhCall(args, { durationMs: Date.now() - started, status: 0 });
    return out;
  } catch (err: any) {
    recordGhCall(args, { durationMs: Date.now() - started, status: typeof err?.status === "number" ? err.status : 1, stderr: err?.stderr ?? null });
    throw err;
  }
}

/** Throttled (slot, one secondary-limit or transport backoff) `execFileSync("gh", args, options)`; each spawn is recorded. Rethrows the original error. */
export function ghSync(args: string[], options: ExecFileSyncOptions & { cwd?: string } = {}): string | Buffer {
  return ghExecFileSync("gh", args, options, { execFile: recordedExecFileSync });
}

/** Command-aware `execFileSync` default for seams that take a command: records only `gh` calls. */
export function execFileSyncRecorded(command: string, args: string[], options?: ExecFileSyncOptions & { cwd?: string }): string | Buffer {
  return command === "gh" ? ghSync(args, options) : execFileSync(command, args, options);
}

const execFileAsync = promisify(execFile);

/** Throttled (slot, one secondary-limit or transport backoff) `execFile("gh", args, options)`; each spawn is recorded. Resolves `{ stdout, stderr }`, rethrows the original error. */
export function ghAsync(args: string[], options: Omit<ExecFileOptions, "encoding"> & { cwd?: string; encoding?: BufferEncoding } = {}): Promise<{ stdout: string; stderr: string }> {
  return withSecondaryLimitBackoff(async () => {
    await takeGhSlot({ env: options.env, cwd: options.cwd });
    const started = Date.now();
    try {
      const out = await execFileAsync("gh", args, options);
      recordGhCall(args, { durationMs: Date.now() - started, status: 0 });
      // The options admit only string encodings; the default is utf8.
      return out as { stdout: string; stderr: string };
    } catch (err: any) {
      recordGhCall(args, { durationMs: Date.now() - started, status: typeof err?.code === "number" ? err.code : 1, stderr: err?.stderr ?? null });
      throw err;
    }
  });
}

const STDERR_TAIL_CHARS = 4096;

/**
 * `spawn(command, args, options)` that records the call when `command` is `gh`; returns the child.
 * A piped stderr is tailed for rate-limit detection; an inherited stderr records `rateLimited: null` (unknown).
 */
export function spawnRecorded(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const started = Date.now();
  const child = spawn(command, args, options);
  if (command !== "gh") return child;
  let tail = "";
  child.stderr?.on("data", (chunk) => { tail = `${tail}${chunk}`.slice(-STDERR_TAIL_CHARS); });
  child.on("close", (code) => recordGhCall(args, { durationMs: Date.now() - started, status: code ?? 1, stderr: child.stderr ? tail : null }));
  return child;
}

export interface GhCallSummary {
  total: number;
  graphql: number;
  graphqlShare: number;
  rateLimited: number;
  perScript: Record<string, number>;
  perPr: Record<string, number>;
  perMinute: Record<string, number>;
}

const tally = (map: Record<string, number>, key: string) => { map[key] = (map[key] ?? 0) + 1; };

/** Summarize JSONL log text. Malformed lines are skipped. */
export function summarizeGhCalls(text: string): GhCallSummary {
  const summary: GhCallSummary = { total: 0, graphql: 0, graphqlShare: 0, rateLimited: 0, perScript: {}, perPr: {}, perMinute: {} };
  for (const line of text.split("\n")) {
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    summary.total += 1;
    if (rec.kind === "graphql") summary.graphql += 1;
    if (rec.rateLimited) summary.rateLimited += 1;
    tally(summary.perScript, rec.script ?? "unknown");
    if (rec.pr != null) tally(summary.perPr, String(rec.pr));
    tally(summary.perMinute, String(rec.timestamp ?? "").slice(0, 16));
  }
  summary.graphqlShare = summary.total === 0 ? 0 : Number((summary.graphql / summary.total).toFixed(3));
  return summary;
}

/** Read and summarize the log at `logPath`; a missing log is an empty summary. */
export function summarizeGhCallLog(logPath: string | null = resolveGhCallLogPath()): GhCallSummary {
  let text = "";
  if (logPath === null) return summarizeGhCalls(text);
  try { text = readFileSync(logPath, "utf8"); } catch (err: any) { if (err?.code !== "ENOENT") throw err; }
  return summarizeGhCalls(text);
}
