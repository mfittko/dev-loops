// The committed config of a ref, read with `git show`.
import { execFileSync } from "node:child_process";
import { CONFIG_VARIANTS } from "@dev-loops/core/config";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";

// A committed `.devloops` is a small hand-authored config file; 8 MiB is
// already many times larger than any legitimate one, so bounding `git show`
// here only guards against a runaway/corrupt blob, never a real config.
const HEAD_DEVLOOPS_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Read a commit-ish's committed config file `baseName` (default `.devloops`;
 * bare, then `.yaml`/`.yml`/`.json`, matching loadDevLoopConfig's own disk
 * precedence) via `git show`.
 * The ref is any commit-ish: a PR head SHA or `origin/<base>`.
 * Git worktrees of the same repo share one object store, so this succeeds
 * from ANY checkout as long as the head commit was fetched into ANY of
 * them — no need to loop over `resolveLedgerCheckouts` the way ledger BYTE
 * reads do (those are gitignored tmp/ files, not git objects).
 * @returns `ok: false` means either the COMMIT itself isn't resolvable locally
 *   (never fetched anywhere sharing this .git) OR a `baseName` file that DOES
 *   exist at this ref failed to read for some other reason (oversized blob,
 *   object-store error, or a listed file whose blob is missing) — either way
 *   the caller decides: the checkpoint detector fails with `config_load_failed`
 *   for the base read and, with a base ref name, for the head read (without
 *   one the head read falls back to its policy config), and merge-pr
 *   refuses with `configError`. Never silently take DEFAULTS in place of
 *   an override that actually exists. `raw: null` (`ok: true`) means the
 *   commit resolves and every extension was confirmed genuinely ABSENT at
 *   this ref — the commit holds no such file, a legitimate state and not a
 *   failure.
 */
// `Exclude<boolean, true>` is the false type. check-refusal-recovery reads a literal false member in a type as a refusal site.
export function readHeadDevloopsSource(repoRoot: string, headSha: string, baseName = ".devloops"): { ok: true; raw: string | null; path: string } | { ok: Exclude<boolean, true>; raw?: undefined; path?: undefined } {
  for (const ext of CONFIG_VARIANTS) {
    const relPath = `${baseName}${ext}`;
    const ref = `${headSha}:${relPath}`;
    try {
      // Existence probe FIRST, separate from the content read below, so a
      // read failure on a path that genuinely exists is never confused with
      // the path simply not existing at this extension/ref.
      execFileSync("git", ["cat-file", "-e", ref], { cwd: repoRoot, env: gitEnvNoDirOverrides(), stdio: ["ignore", "ignore", "ignore"], timeout: 30_000 });
    } catch {
      // Absent at this extension for this ref — try the next. cat-file also
      // fails for a listed file whose blob is unreadable, so a file is
      // absent only when the tree does not list it. A listed file or a failed
      // tree check falls through to the content read, which fails closed.
      try {
        const listed = execFileSync("git", ["ls-tree", "--full-tree", headSha, "--", relPath], {
          cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000,
        });
        if (!listed) continue;
      } catch {
        // Fall through to the content read.
      }
    }
    try {
      const raw = execFileSync("git", ["show", ref], {
        cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: HEAD_DEVLOOPS_MAX_BUFFER_BYTES, timeout: 30_000,
      });
      return { ok: true, raw, path: relPath };
    } catch {
      // The path exists at this ref but reading it failed (e.g. it exceeds
      // maxBuffer, or another object-store error) — this is NOT absence, so
      // it must fail CLOSED (never fall through to a later extension, and
      // never reach the raw:null/head-defaults branch below), so the caller
      // cannot silently loosen enforcement to head defaults.
      return { ok: false };
    }
  }
  return commitResolves(repoRoot, headSha) ? { ok: true, raw: null, path: baseName } : { ok: false };
}

export function commitResolves(repoRoot: string, sha: string) {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: repoRoot, env: gitEnvNoDirOverrides(), stdio: ["ignore", "ignore", "ignore"], timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}
