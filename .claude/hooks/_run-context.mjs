// GENERATED from packages/core/src/loop/run-context.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Neutral run-id / async-context contract.
 *
 * The dev-loop async path keys off the harness-neutral `DEVLOOPS_RUN_ID` env var to
 * identify an inspectable per-subagent run (runner ownership, async-start enforcement,
 * human-comment gating), and provides a mint-and-propagate path only on the dispatch surfaces
 * that can carry an env — e.g. the Claude Code harness, where dev-loops itself mints and sets
 * `DEVLOOPS_RUN_ID` when it spawns the async subagent. The Pi `subagent` tool exposes no env
 * parameter, so dev-loops cannot inject a run id into a Pi child. A native Pi lane
 * claims with an id synthesized from `PI_SESSION_ID` instead (see below).
 *
 * Other harnesses may already inject their own run-id var: pi-subagents <= 0.64 injected
 * `PI_SUBAGENT_RUN_ID` (not `DEVLOOPS_RUN_ID`) into each async subagent's child env, so that
 * name is honored as a recognized legacy run-id alias (precedence after the neutral primary).
 * It is an externally-injected Pi-runtime contract var, not a dev-loops-owned var — dev-loops
 * still mints/propagates only the neutral `DEVLOOPS_RUN_ID`.
 *
 * pi-subagents 0.65 moved children to native in-process Pi `AgentSession`s and dropped the
 * `PI_`-prefixed subprocess-env block entirely, so that legacy alias is no longer injected.
 * The native async runner instead marks a child with `PI_SUBAGENT_CHILD=1` plus a non-empty
 * `PI_SUBAGENT_PARENT_SESSION` (see `NATIVE_PI_ASYNC_MARKERS`). Those markers carry no run id,
 * so without a carrier or lane file, `resolveRunId` synthesizes a stable id from the child's
 * `PI_SESSION_ID` when available, falling back to the parent session when it is absent.
 *
 * Native Codex context uses bounded first-record metadata IO via resolveNativeCodexContext;
 * CODEX_THREAD_ID is only a lookup key.
 *
 * Startup persists the lane's run id in `<worktree>/.pi/dev-loop-run-context.json`
 * (`ensureLaneRunContext`). Implicit Pi runner claim and takeover without a carrier
 * share that publisher under the PR lock. The file serves Claude Code calls that lose
 * exported env vars and Pi descendants whose session ids differ from the coordinator's.
 * In a linked worktree Pi claimants prefer their own session identity; Pi writers
 * prefer the verified lane file to session synthesis.
 */

import crypto from "node:crypto";
import fsDefault from "node:fs";
import path from "node:path";
import os from "node:os";

/**
 * Env var names that carry the async-context run id, in resolution precedence order.
 * The neutral `DEVLOOPS_RUN_ID` is primary; `PI_SUBAGENT_RUN_ID` is the legacy alias
 * pi-subagents <= 0.64 injected into async-subagent child envs. pi-subagents >= 0.65 no
 * longer injects it — see `NATIVE_PI_ASYNC_MARKERS` for the markers that replaced it.
 * These are run-id *carriers* only; the native markers below carry no id and are deliberately
 * kept out of this list so `resolveRunId` never returns a flag value like `"1"`.
 */
export const RUN_ID_MARKERS = Object.freeze(["DEVLOOPS_RUN_ID", "PI_SUBAGENT_RUN_ID"]);

/** Neutral env var name used when minting/propagating a run id. */
export const NEUTRAL_RUN_ID_VAR = "DEVLOOPS_RUN_ID";

/**
 * Native Pi async-runner markers (pi-subagents >= 0.65), which carry no run id.
 *
 * The child flag plus a non-empty parent session id are the async-start evidence; the runner
 * marker is set on the detached runner env and corroborates, but is never sufficient alone.
 */
export const NATIVE_PI_CHILD_MARKER = "PI_SUBAGENT_CHILD";
export const NATIVE_PI_PARENT_SESSION_MARKER = "PI_SUBAGENT_PARENT_SESSION";
export const NATIVE_PI_RUNNER_MARKER = "PI_ASYNC_NATIVE_RUNNER";

/**
 * Pi's per-child session id. Deliberately NOT an async-context signal: the Pi runtime injects
 * it into every Pi shell's env, the main agent's included, so on its own it proves nothing
 * about being an async child. Inside a native async child it is what distinguishes sibling
 * children of one parent session, so it is the preferred source for the synthesized run id
 * and is kept out of `NATIVE_PI_ASYNC_MARKERS` on purpose.
 */
export const NATIVE_PI_SESSION_MARKER = "PI_SESSION_ID";

/** Native Pi async-runner markers, in the order the async-start contract documents them. */
export const NATIVE_PI_ASYNC_MARKERS = Object.freeze([
  NATIVE_PI_CHILD_MARKER,
  NATIVE_PI_PARENT_SESSION_MARKER,
  NATIVE_PI_RUNNER_MARKER,
]);

/**
 * Context carriers and lookup keys to strip for an isolated environment. CODEX_THREAD_ID
 * alone is not evidence; native Codex metadata must corroborate it.
 */
export const ASYNC_CONTEXT_ENV_MARKERS = Object.freeze([
  ...RUN_ID_MARKERS,
  ...NATIVE_PI_ASYNC_MARKERS,
  "CODEX_THREAD_ID",
]);

/** State-file name (under `.pi/`, consistent with existing dev-loop checkpoint files). */
export const RUN_CONTEXT_FILENAME = "dev-loop-run-context.json";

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

/** Current native session header compatibility bridge; never returns instructions or history. */
export function validateNativeCodexMetadata(header, threadId) {
  const payload = header?.payload;
  const spawn = payload?.source?.subagent?.thread_spawn;
  const parent = payload?.parent_thread_id;
  if (typeof threadId !== "string" || !threadId || header?.type !== "session_meta" || payload?.id !== threadId ||
      typeof parent !== "string" || !parent.trim() || parent.trim() === threadId ||
      spawn?.parent_thread_id !== parent || !Number.isSafeInteger(spawn?.depth) || spawn.depth < 1 ||
      !(spawn.agent_role === null || typeof spawn.agent_role === "string") ||
      !(spawn.agent_path === null || typeof spawn.agent_path === "string")) {
    return { status: "rejected", reason: "Unsupported or mismatched native Codex child metadata (id, parent, source or depth)." };
  }
  return { status: "valid", reason: "Verified native Codex thread_spawn child.",
    threadId, runId: `codex-thread-${threadId}`, parentThreadId: parent, depth: spawn.depth,
    agentPath: spawn.agent_path, agentRole: spawn.agent_role };
}

/**
 * Discovery failure codes, mapped back to the header reader's existing prose so the
 * bounded discovery can be shared without changing the identity reader's contract.
 */
const CODEX_DISCOVERY_PROSE = Object.freeze({
  entry_bound: "Native Codex discovery directory exceeds entry bound.",
  not_regular_file: "Native Codex metadata is not a regular file.",
  ambiguous: "Native Codex metadata is ambiguous.",
  not_found: "Native Codex session metadata not found.",
  unreadable: "Native Codex metadata is unreadable or malformed.",
});

/**
 * Operator prose for one bounded-discovery failure code.
 *
 * Total by construction. A code this reader has no prose for yet (a future discovery
 * branch) must still leave a rejected result carrying a diagnostic, so the lookup
 * falls back to the unreadable prose rather than yielding `undefined`.
 *
 * @param {string} code
 * @returns {string}
 */
export function describeCodexDiscoveryFailure(code) {
  return CODEX_DISCOVERY_PROSE[code] ?? CODEX_DISCOVERY_PROSE.unreadable;
}

/** Native Codex thread identities are UUIDv7; one validator serves both readers. */
const UUIDV7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * True when `value` is the UUIDv7 shape native Codex thread identities use.
 *
 * Shared so request validation in the terminal-evidence adapter and discovery here
 * cannot drift to two different notions of a valid lookup key.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isNativeCodexThreadId(value) {
  return typeof value === "string" && UUIDV7_PATTERN.test(value);
}

/**
 * The one native Codex home resolution.
 *
 * Both the header-only identity reader and the terminal-evidence adapter derive the
 * native store from here, so a change (a new alias, a different default) moves both
 * to the same root instead of separating one reader's probe from the other's read.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function resolveNativeCodexHome(env = process.env) {
  return env?.CODEX_HOME || (env?.HOME ? path.join(env.HOME, ".codex") : path.join(os.homedir(), ".codex"));
}

/**
 * Resolve the one rollout journal belonging to a native Codex thread.
 *
 * Finite UUIDv7-date discovery, bounded entry count, one match or none: no
 * recursive history scan, no global session search and no cache. Shared by the
 * header-only identity reader and the terminal-evidence adapter so both bind to
 * the same single journal file instead of adding a second locator.
 *
 * A lookup key that is not a UUIDv7 identity is reported as `not_found`: it names no
 * thread, so there is nothing to read. Reporting it as `unreadable` (a thrown parse
 * error surfacing as IO prose) would mislabel the failure class.
 *
 * @param {object} params
 * @param {string} params.threadId - UUIDv7 thread identity used as the filename suffix.
 * @param {Record<string, string|undefined>} [params.env]
 * @param {typeof import("node:fs")} [params.fs]
 * @returns {{ ok: true, file: string } | { ok: false, code: "entry_bound"|"not_regular_file"|"ambiguous"|"not_found"|"unreadable" }}
 */
export function resolveCodexRolloutJournal({ threadId, env = process.env, fs = fsDefault } = {}) {
  if (!isNativeCodexThreadId(threadId)) return { ok: false, code: "not_found" };
  const home = resolveNativeCodexHome(env);
  const createdAt = Number.parseInt(threadId.slice(0, 13).replaceAll("-", ""), 16);
  const matches = [];
  try {
    // Native filenames use local dates; adjacent UTC dates cover that boundary.
    for (const offset of [-1, 0, 1]) {
      const date = new Date(createdAt + offset * 86400000).toISOString().slice(0, 10);
      const directory = path.join(home, "sessions", ...date.split("-"));
      let dir;
      try { dir = fs.opendirSync(directory); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      try {
        let entry;
        let count = 0;
        while ((entry = dir.readSync()) !== null) {
          if (++count > 4096) return { ok: false, code: "entry_bound" };
          if (entry.name.startsWith("rollout-") && entry.name.endsWith(`-${threadId}.jsonl`)) {
            matches.push({ file: path.join(directory, entry.name), isFile: entry.isFile() });
          }
        }
      } finally { dir.closeSync(); }
    }
  } catch {
    return { ok: false, code: "unreadable" };
  }
  // Decide once, after every bounded date directory is scanned, so the typed reason
  // never depends on the order readSync happens to return entries in.
  if (matches.length > 1) return { ok: false, code: "ambiguous" };
  if (matches.length === 1) return matches[0].isFile ? { ok: true, file: matches[0].file } : { ok: false, code: "not_regular_file" };
  return { ok: false, code: "not_found" };
}

/** Finite UUIDv7-date discovery and first-record-only IO; no recursive history scan or cache. */
export function resolveNativeCodexContext({ env = process.env, fs = fsDefault } = {}) {
  const reject = (reason) => ({ status: "rejected", reason });
  const threadId = env?.CODEX_THREAD_ID;
  if (env?.DEVLOOPS_DETACHED === "1") return reject("Detached execution is not a native Codex async child.");
  if (!isNativeCodexThreadId(threadId)) {
    return reject("Native Codex context requires a supported UUIDv7 CODEX_THREAD_ID lookup key.");
  }
  const found = resolveCodexRolloutJournal({ threadId, env, fs });
  if (!found.ok) return reject(describeCodexDiscoveryFailure(found.code));
  try {
    const fd = fs.openSync(found.file, "r");
    try {
      if (!fs.fstatSync(fd).isFile()) return reject("Native Codex metadata is not a regular file.");
      const header = Buffer.alloc(128 * 1024);
      // Read exactly through the first newline, without reading any transcript bytes.
      for (let length = 0; length < header.length; length++) {
        if (fs.readSync(fd, header, length, 1, null) !== 1) return reject("Native Codex metadata header is incomplete.");
        if (header[length] === 10) return validateNativeCodexMetadata(JSON.parse(header.subarray(0, length).toString("utf8")), threadId);
      }
      return reject("Native Codex metadata header exceeds byte bound.");
    } finally { fs.closeSync(fd); }
  } catch {
    return reject("Native Codex metadata is unreadable or malformed.");
  }
}

/**
 * True when the env carries the native Pi async-runner child markers (pi-subagents >= 0.65).
 *
 * Both the child flag and a non-empty parent-session id are required: the child flag is set
 * in-process by the background async runner, and the parent session id is what makes the run
 * inspectable. `NATIVE_PI_RUNNER_MARKER` is deliberately not required — it appears only on the
 * detached runner env, so requiring it would fail closed for other native children.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isNativePiAsyncContext(env = process.env) {
  if (env?.[NATIVE_PI_CHILD_MARKER] !== "1") return false;
  const parentSession = env?.[NATIVE_PI_PARENT_SESSION_MARKER];
  return typeof parentSession === "string" && parentSession.trim().length > 0;
}

/**
 * Synthesize a stable run id for a native Pi async context.
 *
 * Prefers the child's own session id so two sibling children of one parent session get distinct
 * ids; runner coordination accepts an equal run id as an authorized refresh rather than a
 * conflict, so a shared id would degrade the one-runner-per-PR lease. Falls back to the parent
 * session id when the child session id is absent, which keeps the id stable per parent session
 * (same parent session -> same id) rather than returning null.
 *
 * The `pi-session-` prefix keeps a synthesized id distinguishable from a real pi-subagents run
 * id and from a dev-loops-minted `devloops-<uuid>`.
 *
 * @param {string} sessionId - The child's own session id, else the parent session id.
 * @returns {string} `pi-session-<session-id>`
 */
export function synthesizePiRunId(sessionId) {
  return `pi-session-${sessionId.trim()}`;
}

/**
 * The trimmed per-child Pi session id, or null when absent/blank.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|null}
 */
function resolveNativePiChildSessionId(env) {
  const value = env?.[NATIVE_PI_SESSION_MARKER];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Resolve the active run id; native Codex performs bounded metadata IO.
 *
 * Verified native Codex identity takes precedence over inherited carriers and fails closed.
 * Outside Codex, a run-id carrier wins when present. On Pi, writers that pass `cwd`
 * use the live lane file at the linked-worktree root before native session synthesis.
 * Pi claimants instead use their own session id before the lane file, even in a
 * foreground session. This identifies a claimant; it does not grant async eligibility.
 * Native async synthesis uses the child's session id when available, else the parent id.
 * Callers without `cwd` (hook guards, `ensureRunId`) stay env-only. No id returns null.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {{ cwd?: string|null, fs?: typeof import("node:fs"), claimant?: boolean, strictLaneRead?: boolean }} [options]
 * @returns {string|null} The trimmed run id, or null when no identity is available.
 */
export function resolveRunId(env = process.env, { cwd = null, fs = fsDefault, claimant = false, strictLaneRead = false } = {}) {
  const harness = resolveRuntimeHarness(env);
  if (harness === "codex") {
    const native = resolveNativeCodexContext({ env });
    return native.status === "valid" ? native.runId : null;
  }
  for (const marker of RUN_ID_MARKERS) {
    const value = env?.[marker];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  const nativePiAsync = isNativePiAsyncContext(env);
  const piSession = resolveNativePiChildSessionId(env) ?? (nativePiAsync ? env[NATIVE_PI_PARENT_SESSION_MARKER] : null);
  if (claimant && harness === "pi" && piSession !== null) return synthesizePiRunId(piSession);
  // Keep the existing precedence on Claude even if its environment carries Pi markers.
  if (typeof cwd === "string" && cwd.length > 0 && !(nativePiAsync && harness === "claude")) {
    const root = resolveRunContextRoot(cwd, { fs });
    if (root !== null) {
      const fileRunId = readRunContext({ root, fs, verifyPath: harness === "pi", strictLaneRead })?.runId ?? null;
      // The file can arrive with PR content, so only a well-formed id becomes the lane identity.
      if (fileRunId !== null && FILE_RUN_ID_PATTERN.test(fileRunId)) return fileRunId;
    }
  }
  return nativePiAsync ? synthesizePiRunId(piSession) : null;
}

const FILE_RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

// A linked worktree's `.git` file points at `<git dir>/worktrees/<name>`; a submodule's points at `<git dir>/modules/<name>`.
function linkedWorktreeGitDir(dir, fs) {
  try {
    const match = /^gitdir:\s*(.+?)\s*$/im.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"));
    const target = match === null ? null : path.resolve(dir, match[1]);
    return target !== null && path.basename(path.dirname(target)) === "worktrees" ? target : null;
  } catch { return null; }
}

/**
 * The linked-worktree root of `cwd`: the nearest directory, `cwd` included, whose `.git` entry
 * is a file naming a `worktrees/<name>` git dir. Null in the main checkout (a `.git` directory),
 * a submodule checkout and outside a checkout, so a main
 * agent never adopts a lane's run id, and an older main-checkout run-context file (the headless
 * entry writes one) never acts as a lane identity.
 *
 * @param {string} cwd
 * @param {{ fs?: typeof import("node:fs") }} [options]
 * @returns {string|null}
 */
export function resolveRunContextRoot(cwd, { fs = fsDefault } = {}) {
  let dir = path.resolve(cwd);
  for (;;) {
    let gitEntry = null;
    try { gitEntry = fs.statSync(path.join(dir, ".git")); } catch { /* absent: keep walking up */ }
    if (gitEntry) return gitEntry.isFile() && linkedWorktreeGitDir(dir, fs) !== null ? dir : null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Mint a fresh neutral run id.
 *
 * @returns {string} `devloops-<uuid>` (e.g. "devloops-3f2c1e84-...-9a0b")
 */
export function mintRunId() {
  return `devloops-${crypto.randomUUID()}`;
}

/**
 * Build the env fragment that propagates a run id to child processes.
 *
 * Sets the neutral var; child Bash scripts observe it via `resolveRunId`. Callers merge
 * this into the child env (e.g. `{ ...process.env, ...runContextEnv(runId) }`).
 *
 * @param {string} runId
 * @returns {{ DEVLOOPS_RUN_ID: string }}
 */
export function runContextEnv(runId) {
  return { [NEUTRAL_RUN_ID_VAR]: runId };
}

/**
 * Absolute path to the run-context state file for a repo root.
 *
 * @param {string} root - Repository root (or any base dir).
 * @returns {string}
 */
export function runContextPath(root) {
  return path.join(root, ".pi", RUN_CONTEXT_FILENAME);
}

// A symlink would redirect the lane identity; a non-directory parent or non-file target cannot be published.
function assertUsableRunContextPath(file, fs) {
  for (const target of [path.dirname(file), file]) {
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (stat.isSymbolicLink()) {
      throw Object.assign(new Error(`run-context path ${target} is a symlink; remove it so the run id is not written through it`), { code: "RUN_CONTEXT_SYMLINK", path: target });
    }
    if (target === file ? !stat.isFile() : !stat.isDirectory()) {
      const expected = target === file ? "a regular file" : "a directory";
      throw Object.assign(new Error(`run-context path ${target} must be ${expected}`), { code: "RUN_CONTEXT_INCOMPATIBLE_PATH", path: target });
    }
  }
}

/**
 * Persist the run-context state file (for inspection/recovery).
 *
 * @param {object} params
 * @param {string} params.runId
 * @param {string} params.root
 * @param {string} [params.mintedAt] - ISO timestamp; defaults to now. Tests pass a fixed
 *   value for determinism; real runs get a useful inspection/recovery timestamp.
 * @param {boolean|"replace"} [params.atomic] - `true` publishes with a hard link so a concurrent
 *   mint that won keeps its file; `"replace"` publishes a claimed id by atomic replacement.
 * @param {typeof import("node:fs")} [params.fs]
 * @returns {string|null} The path written, or null when `atomic` found a usable concurrent winner.
 */
export function writeRunContext({ runId, root, mintedAt, atomic = false, fs = fsDefault }) {
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new TypeError("writeRunContext: runId must be a non-empty string");
  }
  const file = runContextPath(root);
  assertUsableRunContextPath(file, fs);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    runId: runId.trim(),
    mintedAt: mintedAt ?? new Date().toISOString(),
  };
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  if (!atomic) {
    fs.writeFileSync(file, body, "utf8");
    return file;
  }
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, body, "utf8");
    if (atomic === "replace") {
      fs.renameSync(tmp, file);
      return file;
    }
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      // A symlink planted after the first check must not be adopted as the winner's file.
      assertUsableRunContextPath(file, fs);
      const winner = readRunContext({ root, fs })?.runId ?? null;
      if (winner !== null && FILE_RUN_ID_PATTERN.test(winner)) return null;
      fs.renameSync(tmp, file); // the file is unusable: replace it
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return file;
}

// Read from the same regular file that was inspected, not a redirected pathname.
function readVerifiedLaneContext(file, fs) {
  const dir = path.dirname(file);
  const parent = fs.lstatSync(dir);
  if (!parent.isDirectory()) return null;
  const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const readSnapshot = (entry) => {
    if (!entry.isFile() || !sameEntry(parent, fs.lstatSync(dir))) return null;
    const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile()) return null;
      const raw = sameEntry(opened, entry) ? fs.readFileSync(fd, "utf8") : null;
      const current = fs.lstatSync(file);
      // O_NOFOLLOW covers only the final segment. A heartbeat may replace the file,
      // but never trust a redirected parent or retry anything except a regular replacement.
      if (!current.isFile() || !sameEntry(parent, fs.lstatSync(dir))) return null;
      if (raw !== null && sameEntry(opened, current)) return { raw, current: null };
      if (sameEntry(entry, current)) return null;
      return { raw, current };
    } finally {
      fs.closeSync(fd);
    }
  };
  const first = readSnapshot(fs.lstatSync(file));
  if (!first?.current) return first?.raw ?? null;
  const second = readSnapshot(first.current);
  if (!second?.current) return second?.raw ?? null;
  // A regular replacement before open has no displaced bytes to compare. For
  // snapshots we could read, still refuse invalid or inconsistent owners. Only
  // the final stable live entry can supply the lane identity.
  const owners = [first.raw, second.raw].filter((raw) => raw !== null).map((raw) => parseRunContext(raw)?.runId);
  if (owners.some((owner) => !owner || !FILE_RUN_ID_PATTERN.test(owner) || owner !== owners[0])) return null;
  const live = readSnapshot(second.current);
  return live?.current === null ? live.raw : null;
}

function parseRunContext(raw) {
  if (raw === null) return null;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed.runId !== "string" || !parsed.runId.trim()) return null;
  return {
    runId: parsed.runId.trim(),
    mintedAt: parsed.mintedAt ?? null,
    ...(typeof parsed.lastHeartbeatAt === "string" ? { lastHeartbeatAt: parsed.lastHeartbeatAt } : {}),
  };
}

/**
 * Read the run-context state file, or null when absent/unparseable.
 *
 * @param {object} params
 * @param {string} params.root
 * @param {typeof import("node:fs")} [params.fs]
 * @param {boolean} [params.verifyPath] - Reject a redirected Pi lane identity.
 * @param {boolean} [params.strictLaneRead] - A locked mutation distinguishes an I/O failure from an absent or invalid identity.
 * @returns {{ runId: string, mintedAt: string|null }|null}
 */
export function readRunContext({ root, fs = fsDefault, verifyPath = false, strictLaneRead = false }) {
  const file = runContextPath(root);
  try {
    return parseRunContext(verifyPath ? readVerifiedLaneContext(file, fs) : fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (strictLaneRead && error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

/**
 * Delete the lane's run-context file when it holds `runId`, so the next `--claim` mints a fresh id.
 * Best-effort: a redirected path, another run id, no linked worktree or a failed delete leaves the file.
 *
 * @param {object} params
 * @param {string} params.runId
 * @param {string} params.cwd
 * @param {typeof import("node:fs")} [params.fs]
 * @returns {boolean} true when the file was deleted
 */
export function clearRunContextForRun({ runId, cwd, fs = fsDefault }) {
  try {
    const root = resolveRunContextRoot(cwd, { fs });
    if (root === null || readRunContext({ root, fs })?.runId !== runId) return false;
    const file = runContextPath(root);
    assertUsableRunContextPath(file, fs);
    fs.rmSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stamp `lastHeartbeatAt` on this lane's run-context file (stale-lane report, issue 1963).
 * Writes only in a linked worktree whose file `runId` equals the resolved run id. The
 * read-only startup preview that `loop info` spawns uses a non-matching identity.
 * Pi PR startup callers check the live PR claim under its lock; this helper does not
 * update the claim. It keeps `runId` and `mintedAt` and publishes with temp file plus
 * rename. A caller can pin `expectedStatePath` to prevent redirecting the heartbeat
 * if the checkout root changes.
 *
 * @returns {string|null} The time written, or null when nothing was written.
 */
export function refreshRunContextHeartbeat({ env = process.env, cwd, expectedStatePath = null, now = new Date(), fs = fsDefault } = {}) {
  const root = typeof cwd === "string" && cwd.length > 0 ? resolveRunContextRoot(cwd, { fs }) : null;
  if (root === null) return null;
  const file = runContextPath(root);
  if (expectedStatePath !== null && file !== expectedStatePath) return null;
  const pi = resolveRuntimeHarness(env) === "pi";
  const current = readRunContext({ root, fs, verifyPath: pi });
  if (current === null || (pi && !FILE_RUN_ID_PATTERN.test(current.runId)) || current.runId !== resolveRunId(env, { cwd, fs })) return null;
  assertUsableRunContextPath(file, fs);
  const lastHeartbeatAt = now.toISOString();
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ runId: current.runId, mintedAt: current.mintedAt, lastHeartbeatAt }, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return lastHeartbeatAt;
}

/**
 * Resolve the active run id, or mint one and persist a run-context state file.
 *
 * This is the "mint at startup and propagate" primitive a Claude dev-loop agent (or a
 * headless entry) calls before dispatching child work. When the env already carries a
 * `DEVLOOPS_RUN_ID`, it is reused and no new id is minted.
 *
 * @param {object} [params]
 * @param {Record<string, string|undefined>} [params.env]
 * @param {string} [params.root]
 * @param {string} [params.mintedAt] - ISO timestamp for the state file (determinism).
 * @param {boolean} [params.atomic] - Publish the file atomically and reuse a concurrent winner's id.
 * @param {typeof import("node:fs")} [params.fs]
 * @returns {{ runId: string, minted: boolean, statePath: string|null }}
 */
export function ensureRunId({ env = process.env, root, mintedAt, atomic = false, fs = fsDefault } = {}) {
  const existing = resolveRunId(env);
  if (existing) {
    return { runId: existing, minted: false, statePath: null };
  }
  if (resolveRuntimeHarness(env) === "codex") throw new Error("Cannot mint a run identity for unverified native Codex context.");
  const runId = mintRunId();
  let statePath = null;
  if (typeof root === "string" && root.length > 0) {
    statePath = writeRunContext({ runId, root, mintedAt, atomic, fs });
    if (statePath === null) {
      return { runId: readRunContext({ root, fs }).runId, minted: false, statePath: null };
    }
  }
  return { runId, minted: true, statePath };
}

/**
 * Give a claiming lane a run id that later commands resolve without an env var.
 *
 * In a linked worktree, `loop startup --claim` and implicit Pi runner acquisition
 * resolve the claimant before looking at the file, so a competing Pi session keeps
 * its own id. Explicit carriers still win. Reuse a verified matching Pi lane file,
 * persist the claimant's id for writers, or mint at startup if no identity is
 * available. Native Codex never mints or writes here.
 *
 * @param {object} params
 * @param {Record<string, string|undefined>} [params.env]
 * @param {string} params.cwd
 * @param {string} [params.mintedAt]
 * @param {boolean} [params.deferPiWrite] - Prepare the Pi run id and expected lane path
 *   without writing; the caller publishes after checking PR runner ownership.
 * @param {string|null} [params.expectedStatePath] - Prepared publication path; refuse if it has moved.
 * @param {typeof import("node:fs")} [params.fs]
 * @returns {{ runId: string, minted: boolean, statePath: string|null }|null} `statePath` is the
 *   run-context file path holding the id (or the expected path when deferring), else null.
 *   The result is null on native Codex or when outside a linked worktree with no env identity.
 */
export function ensureLaneRunContext({ env = process.env, cwd, mintedAt, deferPiWrite = false, expectedStatePath = null, fs = fsDefault } = {}) {
  const harness = resolveRuntimeHarness(env);
  if (harness === "codex") return null;
  const root = resolveRunContextRoot(cwd, { fs });
  const file = root === null ? null : runContextPath(root);
  if (expectedStatePath !== null && file !== expectedStatePath) {
    throw Object.assign(new Error(`Could not publish the run-context file at ${expectedStatePath}`), { code: "RUN_CONTEXT_PATH_CHANGED" });
  }
  // Outside a linked lane the startup id must be resolvable by ordinary writers without a file.
  const envRunId = resolveRunId(env, { claimant: root !== null });
  const existing = envRunId ?? (root === null ? null : resolveRunId(env, { cwd, fs }));
  if (harness === "pi" && file !== null) {
    if (existing !== null && !FILE_RUN_ID_PATTERN.test(existing)) {
      throw Object.assign(new Error("Invalid Pi run id for the lane file (expected 1–128 ASCII letters, digits, dots, underscores, colons or hyphens)"), { code: "RUN_CONTEXT_INVALID_ID" });
    }
    if (deferPiWrite) {
      assertUsableRunContextPath(file, fs);
      return { runId: existing ?? mintRunId(), minted: existing === null, statePath: file };
    }
  }
  if (existing) {
    if (root === null) return { runId: existing, minted: false, statePath: null };
    const piEnvId = harness === "pi" && envRunId !== null;
    // Preflight before reusing a file or taking a PR claim. Publication rechecks the path.
    assertUsableRunContextPath(file, fs);
    if (readRunContext({ root, fs, verifyPath: harness === "pi", strictLaneRead: harness === "pi" && expectedStatePath !== null })?.runId === existing) {
      return { runId: existing, minted: false, statePath: file };
    }
    const carrierId = RUN_ID_MARKERS.map((marker) => env?.[marker]?.trim?.()).find(Boolean);
    const persist = (piEnvId || carrierId === existing) && FILE_RUN_ID_PATTERN.test(existing);
    if (!persist) return { runId: existing, minted: false, statePath: null };
    const statePath = writeRunContext({ runId: existing, root, mintedAt, fs, atomic: piEnvId ? "replace" : false });
    excludeRunContextFile(root, fs);
    return { runId: existing, minted: false, statePath };
  }
  if (root === null) return null;
  // Mint through ensureRunId with an atomic publish: a concurrent startup's winner id is reused.
  const result = ensureRunId({ env, root, mintedAt, atomic: true, fs });
  if (result.minted) excludeRunContextFile(root, fs);
  // A lost race reports no path, but the winner's file holds the id.
  return result.statePath === null ? { ...result, statePath: runContextPath(root) } : result;
}

/** Shared startup and runner publisher: reuse a verified matching Pi file or publish at the pinned path under the PR lock. */
export function publishPiLaneRunContext(prepared, { env, cwd }) {
  const published = ensureLaneRunContext({
    env: { ...env, ...runContextEnv(prepared.runId) }, cwd, expectedStatePath: prepared.statePath,
  });
  return { ...published, minted: prepared.minted };
}

// Keep the lane file out of `git add` in a consumer repo with no ignore entry: one line in the common git dir's info/exclude.
function excludeRunContextFile(root, fs) {
  const entry = `.pi/${RUN_CONTEXT_FILENAME}`;
  try {
    const exclude = path.join(path.dirname(path.dirname(linkedWorktreeGitDir(root, fs))), "info", "exclude");
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    if (current.split(/\r?\n/u).includes(entry)) return;
    fs.appendFileSync(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${entry}\n`);
  } catch { /* best-effort: the file is still written */ }
}
