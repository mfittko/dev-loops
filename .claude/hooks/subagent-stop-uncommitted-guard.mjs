#!/usr/bin/env node
/**
 * SubagentStop uncommitted-work guard (#1619).
 *
 * `scripts/loop/cleanup-worktree.mjs` runs `git worktree remove --force` for its `--issue`, `--pr`
 * and `--path` selectors, so uncommitted changes in a worktree are destroyed with no warning — the
 * only data-loss gap in the enforcement audit. `LOCAL-COMMIT-BEFORE-EXIT` existed only as prose; this hook makes it
 * mechanical: when a subagent stops with a dirty worktree under `tmp/worktrees/`, refuse the
 * stop (exit code 2 + plain-text stderr naming `LOCAL-COMMIT-BEFORE-EXIT`; a `Dirty paths (N):` header
 * with the full dirty count, up to 50 listed paths, and — when there are more than 50 — a
 * trailing `… and X more` line with the remaining count) so the subagent commits before
 * exiting. Post-merge cleanup that force-removes worktrees can no longer destroy uncommitted
 * work silently.
 *
 * Limit, for both dirt sources below: the guard refuses once per stop sequence. A second stop
 * (`stop_hook_active`) is allowed with an advisory that lists the dirty paths.
 *
 * The guard uses one allowlist of editing roles (`developer`, `fixer`, `docs`, `quality`,
 * `general-purpose`, `dev-loop`; a plugin prefix such as `dev-loops:` normalizes away) and fails
 * closed on a missing or empty agent type. Every other role (judge, review, refiner, Explore, ...)
 * gets an advisory allow, so a role that cannot commit never loops with no exit. The hook is registered in
 * `.claude/hooks/hooks.json` (plugin) and `.claude/settings.json` (this checkout, which disables the plugin).
 *
 * Interactive sessions awaiting commit authorization set `DEVLOOPS_COMMIT_AUTH_PENDING=1` (an
 * opt-in operator/coordination-path signal, like `DEVLOOPS_MAIN_AGENT_READONLY`) and are
 * exempt — they legitimately hold uncommitted work while waiting for the operator.
 *
 * The editing roles in `EDITING_SUBAGENT_ROLES` stay enforced: an editing
 * sub-delegate commits its own work before exit. There is no
 * "LOCAL EDITS ONLY: no commit" orchestrator-owned-commit split — that pattern deadlocked an
 * editing subagent under a task-scoped no-commit instruction when the orchestrator could not set a
 * per-dispatch env var (#1936), so it was removed along with its `DEVLOOPS_ORCHESTRATOR_OWNS_COMMIT`
 * exemption (#1786). An orchestrator that wants one consolidated commit performs the edits itself.
 *
 * Edited-path source (`LOCAL-COMMIT-BEFORE-EXIT`): most lane workers keep their cwd in the main checkout and edit a worktree
 * through absolute paths. The hook also reads the transcript at `agent_transcript_path`, collects the
 * `tmp/worktrees/` targets of `Write`, `Edit`, `MultiEdit` and `NotebookEdit` calls, and runs
 * `git status --porcelain -- <edited paths>` in each listed worktree root that does not contain the cwd.
 * A missing or unreadable transcript, an unparsable line and a failed `git status` add nothing.
 *
 * A cwd outside `tmp/worktrees/` is unaffected by the cwd check; a clean worktree stops normally; a non-git cwd
 * (git unavailable) allows the stop (nothing to guard).
 *
 * The SubagentStop block contract differs from PreToolUse: block = exit code 2 with the reason
 * as plain text on stderr (fed back to the subagent so it continues), allow = exit 0.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  decideSubagentStopGuard,
  DEVLOOPS_COMMIT_AUTH_PENDING_VAR,
} from "./_hook-decisions.mjs";
import { readHookInput } from "./_hook-io.mjs";
import { isUnderWorktreePath, parseAllWorktreePaths, realpathNearestExisting, resolveContainingWorktreeRoot } from "./_worktree-guard.mjs";

export function evaluateSubagentStop(input, {
  env = process.env,
  cwdFallback = process.cwd(),
  execFileSyncImpl = execFileSync,
} = {}) {
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : cwdFallback;
  // Claude exposes `agent_type` inside a subagent (null in the main agent). Only an editing role or a
  // null, missing or empty agent type is blocked — see decideSubagentStopGuard.
  const agentType = typeof input?.agent_type === "string" ? input.agent_type : null;
  const pendingCommitAuthorization = env[DEVLOOPS_COMMIT_AUTH_PENDING_VAR] === "1";

  let porcelain = "";
  try {
    // Bounded: a stalled `git status` (slow/networked FS, held index lock) must not hang the
    // subagent stop. On timeout git is killed and execFileSync throws → caught → porcelain=""
    // → fail-safe allow (better than blocking the exit with no message).
    // maxBuffer is raised to 10MB: the Node default (1MB) makes execFileSync throw once
    // `git status --porcelain` output crosses that size, which the catch would turn into a
    // fail-safe allow — defeating the guard exactly when the most work is at risk.
    porcelain = execFileSyncImpl("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    // Not a git repo / git unavailable / status timed out — nothing to guard, allow the stop.
    porcelain = "";
  }

  return decideSubagentStopGuard({
    cwd,
    porcelain,
    pendingCommitAuthorization,
    agentType,
    editedDirty: collectEditedDirty(input?.agent_transcript_path, cwd, execFileSyncImpl),
    stopHookActive: input?.stop_hook_active === true,
  });
}

const EDIT_PATH_KEYS = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };

/**
 * Dirty lines (each prefixed with its worktree root) of the `tmp/worktrees/` paths the subagent edited,
 * read from its transcript, for worktrees that do not contain `cwd` (`LOCAL-COMMIT-BEFORE-EXIT`). Any failure adds nothing.
 */
function collectEditedDirty(transcriptPath, cwd, execFileSyncImpl) {
  const gitOptions = { encoding: "utf8", timeout: 5000, maxBuffer: 10 * 1024 * 1024 };
  const editCalls = new Map(); // tool_use id -> target path
  const failedIds = new Set(); // tool_use ids whose tool_result has is_error true (a denied or failed edit is no edit)
  try {
    if (typeof transcriptPath !== "string" || !transcriptPath) return [];
    for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type === "tool_result" && block.is_error === true) failedIds.add(block.tool_use_id);
        const target = block?.type === "tool_use" ? block.input?.[EDIT_PATH_KEYS[block.name]] : undefined;
        if (typeof target === "string" && path.isAbsolute(target) && isUnderWorktreePath(target)) editCalls.set(block.id ?? Symbol(), target);
      }
    }
    const edited = new Set([...editCalls].filter(([id]) => !failedIds.has(id)).map(([, target]) => target));
    if (edited.size === 0) return [];
    const roots = parseAllWorktreePaths(execFileSyncImpl("git", ["worktree", "list"], { ...gitOptions, cwd }));
    const cwdRoot = resolveContainingWorktreeRoot(cwd, roots);
    const byRoot = new Map();
    // One realpath-normalized path picks the root and is the git pathspec: git does not follow an in-tree symlinked directory.
    for (const file of new Set([...edited].map((p) => realpathNearestExisting(p)))) {
      const root = resolveContainingWorktreeRoot(file, roots);
      if (root === null || root === cwdRoot) continue;
      byRoot.set(root, [...(byRoot.get(root) ?? []), file]);
    }
    const dirty = [];
    for (const [root, files] of byRoot) {
      try {
        const out = execFileSyncImpl("git", ["--literal-pathspecs", "status", "--porcelain", "--", ...files], { ...gitOptions, cwd: root });
        for (const l of out.split("\n")) if (l.trim()) dirty.push(`${root}: ${l.trim()}`);
      } catch {
        // A failed or timed-out status adds no dirty line (fail-safe allow).
      }
    }
    return dirty;
  } catch {
    return [];
  }
}

export function runSubagentStopHook({
  input = readHookInput(),
  env = process.env,
  stderr = process.stderr,
} = {}) {
  const decision = evaluateSubagentStop(input, { env });
  if (decision.decision === "block") {
    // Plain text: exit 2 feeds stderr back raw, so the reason's last line stays a marker line.
    stderr.write(decision.reason + "\n");
    return 2;
  }
  // Surface an advisory reason for an allowed stop without blocking it.
  if (decision.advisory && typeof decision.reason === "string") {
    stderr.write(JSON.stringify({ decision: "allow", advisory: true, reason: decision.reason }) + "\n");
  }
  return 0;
}

if (process.argv[1] && realpathNearestExisting(fileURLToPath(import.meta.url)) === realpathNearestExisting(process.argv[1])) {
  process.exitCode = runSubagentStopHook();
}
