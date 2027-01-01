/** The one rule for the path of a loop-owned worktree. */
import { posix as posixPath, win32 as win32Path } from "node:path";

import { trimmedOrNull } from "./normalize.mts";
import { DEV_LOOP_TARGET_KIND } from "./public-dev-loop-routing-contract.mts";

/**
 * The one canonical spelling of a repo root: separators unified to `/` and
 * redundant segments folded away (a trailing `/`, a trailing `/.`, a doubled
 * separator inside the path) EXCEPT where the fold would destroy the root's own
 * shape — a network share's significant leading `//` and a drive-rooted prefix
 * survive, because the path they name cannot be re-derived from a root-relative
 * one. One logical repo state must yield one `cwd` byte sequence, because a
 * consumer exact-matches this path against the real worktree (issue 2532).
 */
const WINDOWS_ROOT = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

export function canonicalRepoRoot(root: string) {
  // Decide the root's SHAPE from the raw input BEFORE touching separators: `\` is a legal
  // POSIX filename character, so unifying it on a POSIX root names a DIFFERENT directory.
  const windowsShaped = WINDOWS_ROOT.test(root) || root.startsWith("//");
  const unified = windowsShaped ? root.replace(/\\/g, "/") : root;
  // Pick the normalizer from that shape. A drive-rooted or UNC root keeps Windows semantics:
  // `posix.normalize` folds a network share's significant leading `//` into a root-relative
  // POSIX path, and the suffix logic below cannot repair it afterwards. Every other root
  // normalizes as POSIX.
  const normalized = windowsShaped
    ? win32Path.normalize(unified).replace(/\\/g, "/")
    : posixPath.normalize(unified);
  // Both normalizers PRESERVE a trailing separator, which would defeat the suffix
  // comparison below, so strip it here while keeping the root separator itself.
  const stripped = normalized.replace(/\/+$/u, "");
  if (stripped.length === 0) return normalized;
  // A bare drive (`C:`) is drive-RELATIVE: it names the current directory on that drive,
  // not the drive root. Keep the separator that makes it absolute, or the join below emits
  // a path no consumer can exact-match against the real worktree.
  return /^[A-Za-z]:$/u.test(stripped) ? `${stripped}/` : stripped;
}

/**
 * Join segments under an already-canonical root through the path library for the root's
 * SHAPE, never string interpolation. A root that IS a separator (`/`) cannot double it, a
 * drive root (`C:/`) cannot degrade to the drive-relative `C:`, and a network share's
 * significant leading `//` survives. The unified `/` spelling this module emits is restored
 * afterwards, because `win32.join` reintroduces backslashes (issue 2532) — but ONLY for a
 * Windows-shaped root, since a POSIX root's literal `\` is part of the directory name.
 */
export function joinUnderRoot(root: string, ...segments: string[]) {
  const windowsShaped = WINDOWS_ROOT.test(root) || root.startsWith("//");
  const joined = (windowsShaped ? win32Path : posixPath).join(root, ...segments);
  return windowsShaped ? joined.replace(/\\/g, "/") : joined;
}

/** Repo-relative root for loop-owned worktrees. The `dev-loops/` namespace */
/** marks them so cleanup can only ever remove its own. */
export const WORKTREE_NAMESPACE = "tmp/worktrees/dev-loops";

/**
 * Resolve the canonical, namespaced worktree path for an issue/PR or a slug.
 * Sole source of truth shared by create, provision, and cleanup. No branch
 * suffix, so the path is recomputable from the issue/PR number or slug alone.
 *
 * @param {{ repoRoot: string, kind?: "issue"|"pr", number?: number, slug?: string }} args
 * @returns {string} Absolute path `<repoRoot>/tmp/worktrees/dev-loops/<slug or kind-number>`
 */
export function resolveWorktreePath({ repoRoot, kind, number, slug }: { repoRoot?: string | null; kind?: string; number?: number; slug?: string } = {}) {
  const root = trimmedOrNull(repoRoot);
  if (!root) throw new Error("resolveWorktreePath: repoRoot is required and must be a non-empty string");
  if (slug !== undefined) {
    // No "/" and no leading ".", so a slug cannot leave the namespace.
    if (typeof slug !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) {
      const error: Error & { recovery?: string } = new Error(`resolveWorktreePath: invalid slug "${slug}"`);
      error.recovery = "Rerun with a slug that matches ^[A-Za-z0-9][A-Za-z0-9._-]*$";
      throw error;
    }
    return joinUnderRoot(canonicalRepoRoot(root), WORKTREE_NAMESPACE, slug);
  }
  const k = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (k !== DEV_LOOP_TARGET_KIND.ISSUE && k !== DEV_LOOP_TARGET_KIND.PR) {
    throw new Error(`resolveWorktreePath: kind must be "issue" or "pr", got "${kind}"`);
  }
  // `!`: Number.isInteger rejects an absent number first.
  if (!Number.isInteger(number) || number! < 1) {
    throw new Error(`resolveWorktreePath: number must be a positive integer, got ${number}`);
  }
  return joinUnderRoot(canonicalRepoRoot(root), WORKTREE_NAMESPACE, `${k}-${number}`);
}
