import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { chooseConfigFile, loadDevLoopConfigStrict } from "../config/config.mts";
import { resolveRepoRoot } from "../loop/git-env.mts";
import type { ItemRef, ProjectRef, ProjectSelector } from "./board-access.mts";

export type { ItemRef, ProjectRef, ProjectSelector };

/** `.devloops` values are parsed YAML or JSON. */
interface DevloopsSettings {
  settings?: any;
  tracker?: any;
  priorities?: any;
  error?: string;
}

// Read the chosen `.devloops` file. Returns { settings: <queue>, tracker, priorities }
// (priorities raw, for resolvePriorities), { error } when that file is unusable, and nulls when
// no file exists. The one `.devloops` reader for the queue tooling. It does not throw: the
// best-effort board steps report `error` after their command has written.
// A malformed tracker gives `tracker: null` beside the usable queue settings.
export function readDevloopsSettings(repoRoot: string): DevloopsSettings {
  let file = path.join(repoRoot, ".devloops");
  try {
    const found = chooseConfigFile(file);
    if (!found) return { settings: null, tracker: null };
    file = found;
    const raw = readFileSync(file, "utf8");
    const settings = file.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error("settings must be an object");
    }
    const { queue, tracker, priorities } = settings;
    if (tracker !== undefined && (!tracker || typeof tracker !== "object" || Array.isArray(tracker))) {
      return { settings: queue ?? null, tracker: null, priorities };
    }
    return { settings: queue ?? null, tracker: tracker ?? null, priorities };
  } catch (err) {
    return { error: `${file}: ${(err as Error).message}` };
  }
}

// The loader's verdict (parse, file schema, every layer) for a command that must not write on a broken settings file.
async function requireDevloopsSettings(repoRoot: string): Promise<void> {
  try {
    // The loader does no upward walk, so a subdirectory needs the root here.
    await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  } catch (err) {
    // The queue commands map CONFIG_ERROR to exit 2.
    throw Object.assign(err as Error, { code: "CONFIG_ERROR" });
  }
}

// Read a `tracker.board` selector: { project } for a positive integer number,
// else { title } for a non-empty title, else null.
export function boardSelector(board: any): { project?: number; title?: string } | null {
  if (!board || typeof board !== "object") return null;
  if (Number.isInteger(board.number) && board.number > 0) return { project: board.number };
  if (typeof board.title === "string" && board.title.trim().length > 0) return { title: board.title.trim() };
  return null;
}

// Read .devloops queue settings. Returns { project }, { title }, and/or
// { olderThanDays } when configured; null on a missing/bad file.
//
// The board resolves from `tracker.board` (the tracker-agnostic seam) — same
// source as loadBoardConfig in ../loop/queue-board-sync.mts and
// resolveTrackerBoard in ../config/config.mts.
function resolveSettings(cwd: string) {
  const { settings: queue, tracker, error } = readDevloopsSettings(cwd);
  if (error) return null;
  const out: { project?: number; title?: string; olderThanDays?: number } = { ...boardSelector(tracker?.board) };
  if (Number.isInteger(queue?.archiveOlderThanDays) && queue.archiveOlderThanDays > 0) {
    out.olderThanDays = queue.archiveOlderThanDays;
  }
  return queue || Object.keys(out).length > 0 ? out : null;
}

// Shape of the node IDs this tooling actually receives from the Projects V2
// API (e.g. "PVT_…", "PVTI_…", "I_…", "PR_…"): a type prefix, "_", then a
// base64url-ish payload. Intentionally narrower than an arbitrary GraphQL
// global node ID (which is opaque and carries no guaranteed prefix_payload
// shape). The payload alphabet includes "-" and "_" (base64url), which a
// plain [A-Za-z0-9_] class rejects — the exact shape that broke real PVTI_
// ids containing a hyphen.
const NODE_ID_RE = /^[A-Za-z]+_[A-Za-z0-9_-]+$/;

// Parse a --project value into { kind:"id"|"number"|"uri", ... }. Throws
// INVALID_PROJECT on empty/malformed input (bare "0" is rejected too).
//
// Supported forms:
//   <n>           positive integer  → { kind:"number", value:<n> }
//   <NODE_ID>     project node ID (prefix_payload shape) → { kind:"id", value:<NODE_ID> }
//   https://github.com/users/<login>/projects/<n>
//   https://github.com/orgs/<login>/projects/<n>
//                 board URI        → { kind:"uri", number:<n>, owner:<login>, ownerKind:"user"|"org" }

// GitHub Projects V2 board URI pattern (user- or org-scoped boards).
const BOARD_URI_RE = /^https:\/\/github\.com\/(users|orgs)\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/projects\/(\d+)$/;

function parseProjectRef(raw: unknown): ProjectRef {
  if (!raw || typeof raw !== "string" || raw.trim().length === 0) {
    throw Object.assign(new Error("--project is required"), { code: "INVALID_PROJECT" });
  }
  const trimmed = raw.trim();

  // Board URI: https://github.com/users/<login>/projects/<n>
  //            https://github.com/orgs/<login>/projects/<n>
  const uriMatch = BOARD_URI_RE.exec(trimmed);
  if (uriMatch) {
    const ownerKind = uriMatch[1] === "users" ? "user" : "org";
    const owner = uriMatch[2];
    const number = Number(uriMatch[3]);
    if (number < 1) {
      throw Object.assign(
        new Error(`--project board URI must reference a positive project number, got "${raw}"`),
        { code: "INVALID_PROJECT" },
      );
    }
    return { kind: "uri", number, owner, ownerKind };
  }

  const asNum = Number(trimmed);
  if (Number.isInteger(asNum) && asNum > 0 && String(asNum) === trimmed) {
    return { kind: "number", value: asNum };
  }
  if (NODE_ID_RE.test(trimmed)) {
    return { kind: "id", value: trimmed };
  }
  throw Object.assign(
    new Error(`--project must be a positive integer, a node ID, or a board URI, got "${raw}"`),
    { code: "INVALID_PROJECT" },
  );
}

// Parse an item ref into { kind:"id"|"number" }. Throws INVALID_ITEM on
// empty/malformed input (bare "0" is rejected too). Shared by every item-ref
// consumer (move-queue-item --item; reorder-queue-item --item/--after/
// positionals) so the accepted node-ID alphabet is defined once. `label`
// names the flag/argument in error messages.
//
// Supported forms:
//   <n>           positive integer → { kind:"number", value:<n> }
//   <NODE_ID>     item node ID      → { kind:"id", value:<NODE_ID> }
function parseItemRef(raw: unknown, label = "--item"): ItemRef {
  if (!raw || typeof raw !== "string" || raw.trim().length === 0) {
    throw Object.assign(new Error(`${label} is required`), { code: "INVALID_ITEM" });
  }
  const trimmed = raw.trim();
  const asNum = Number(trimmed);
  if (Number.isInteger(asNum) && asNum > 0 && String(asNum) === trimmed) {
    return { kind: "number", value: asNum };
  }
  if (NODE_ID_RE.test(trimmed)) {
    return { kind: "id", value: trimmed };
  }
  throw Object.assign(new Error(`${label} must be a positive integer or an item node ID, got "${raw}"`), { code: "INVALID_ITEM" });
}

// Selector precedence: explicit --project ref wins; else resolve by board title
// from .devloops (passed as args.projectTitle by runCli). Fail closed if neither.
function resolveProjectSelector(args: { project?: unknown; projectTitle?: unknown }): ProjectSelector {
  const hasProjectRef = typeof args.project === "string" && args.project.trim().length > 0;
  const projectRef = hasProjectRef ? parseProjectRef(args.project) : null;
  const projectTitle = !hasProjectRef && typeof args.projectTitle === "string" && args.projectTitle.trim().length > 0
    ? args.projectTitle.trim()
    : null;
  if (!projectRef && !projectTitle) {
    throw Object.assign(
      new Error("--project is required (or set tracker.board number / title in .devloops)"),
      { code: "INVALID_PROJECT" },
    );
  }
  return { projectRef, projectTitle };
}

// Apply .devloops board settings when --project was not passed. Precedence:
// explicit --project flag > tracker.board.number/tracker.board.title. Mutates args.
// A broken settings file refuses, with --project too.
async function applyDevloopsBoard(args: { project?: unknown; projectTitle?: unknown }, cwd: string, config?: DevloopsSettings | null) {
  await requireDevloopsSettings(cwd);
  if (args.project === undefined) {
    const settings = boardSelector((config ?? readDevloopsSettings(cwd)).tracker?.board);
    if (settings?.project) args.project = String(settings.project);
    else if (settings?.title) args.projectTitle = settings.title;
  }
}

export { resolveSettings, parseProjectRef, parseItemRef, resolveProjectSelector, applyDevloopsBoard, requireDevloopsSettings };
import "../config/gh-settings.mts";
export { findProject } from "./board-access.mts";
