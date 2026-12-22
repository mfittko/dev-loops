import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

// Read .devloops (and extension variants). Returns { settings: <queue>, tracker, priorities }
// (priorities raw, for resolvePriorities) from the first usable file, { error } when files
// exist but none is usable, and nulls when no file exists. The one `.devloops` reader for the queue tooling.
// A malformed tracker reports trackerError separately from usable queue settings.
export function readDevloopsSettings(repoRoot) {
  const base = path.join(repoRoot, ".devloops");
  const extensions = ["", ".yaml", ".yml", ".json"];
  let foundError = null;
  for (const ext of extensions) {
    const file = base + ext;
    try {
      // Check the directory entry so a dangling symlink counts as unreadable.
      if (!lstatSync(file, { throwIfNoEntry: false })) continue;
      const raw = readFileSync(file, "utf8");
      const settings = ext === ".json" ? JSON.parse(raw) : parseYaml(raw);
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        throw new Error(`${file}: settings must be an object`);
      }
      const { queue, tracker, priorities } = settings;
      if (tracker !== undefined && (!tracker || typeof tracker !== "object" || Array.isArray(tracker))) {
        return { settings: queue ?? null, tracker: null, priorities, trackerError: `${file}: tracker must be an object` };
      }
      return { settings: queue ?? null, tracker: tracker ?? null, priorities };
    } catch (err) {
      foundError ??= err;
    }
  }
  if (foundError) return { error: foundError.message };
  return { settings: null, tracker: null };
}

// Read a `tracker.board` selector: { project } for a positive integer number,
// else { title } for a non-empty title, else null.
export function boardSelector(board) {
  if (!board || typeof board !== "object") return null;
  if (Number.isInteger(board.number) && board.number > 0) return { project: board.number };
  if (typeof board.title === "string" && board.title.trim().length > 0) return { title: board.title.trim() };
  return null;
}

// Read .devloops queue settings. Returns { project }, { title }, and/or
// { olderThanDays } when configured; null on a missing/bad file.
//
// The board resolves from `tracker.board` (the tracker-agnostic seam) — same
// source as loadBoardConfig in ../loop/queue-board-sync.mjs and
// resolveTrackerBoard in ../config/config.mjs.
function resolveSettings(cwd) {
  const { settings: queue, tracker, error } = readDevloopsSettings(cwd);
  if (error) return null;
  const out = { ...boardSelector(tracker?.board) };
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

function parseProjectRef(raw) {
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
function parseItemRef(raw, label = "--item") {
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
function resolveProjectSelector(args) {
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

// Find the project in `projects` matching the resolved selector; throws
// PROJECT_NOT_FOUND (desc: "<id>" / number N / title "T" / URI number N under "<owner>").
function findProject(projects, { projectRef, projectTitle }, owner) {
  let project;
  if (projectRef) {
    if (projectRef.kind === "id") {
      project = projects.find((p) => p.id === projectRef.value);
    } else if (projectRef.kind === "uri") {
      project = projects.find((p) => p.number === projectRef.number);
    } else {
      project = projects.find((p) => p.number === projectRef.value);
    }
  } else {
    project = projects.find((p) => p.title === projectTitle);
  }
  if (!project) {
    const desc = projectRef
      ? (projectRef.kind === "id"
          ? `"${projectRef.value}"`
          : projectRef.kind === "uri"
            ? `URI number ${projectRef.number} under "${projectRef.owner}"`
            : `number ${projectRef.value}`)
      : `title "${projectTitle}"`;
    throw Object.assign(
      new Error(`Project ${desc} not found under owner "${owner}"`),
      { code: "PROJECT_NOT_FOUND" },
    );
  }
  return project;
}

// Apply .devloops board settings when --project was not passed. Precedence:
// explicit --project flag > tracker.board.number/tracker.board.title. Mutates args.
function applyDevloopsBoard(args, cwd, config) {
  if (args.project === undefined) {
    const settings = boardSelector((config ?? readDevloopsSettings(cwd)).tracker?.board);
    if (settings?.project) args.project = String(settings.project);
    else if (settings?.title) args.projectTitle = settings.title;
  }
}

export { resolveSettings, parseProjectRef, parseItemRef, resolveProjectSelector, findProject, applyDevloopsBoard };
