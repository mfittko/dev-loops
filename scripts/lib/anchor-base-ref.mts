import { spawnSync } from "node:child_process";
import { gitEnvNoDirOverrides } from "./repo-root.mts";

/** Strip one leading `refs/remotes/origin/`, `refs/heads/` or `origin/`; any other value is returned unchanged. */
export function normalizeBaseBranch<T>(base: T): T | string {
  return typeof base === "string" ? base.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/u, "") : base;
}

/** True for a plain branch name; false for HEAD and revision expressions. A hex-only value is a valid name; callers probe the remote to tell a SHA from a branch. `/` is allowed only on request. */
export function isBranchName(base: unknown, { allowSlash = false }: { allowSlash?: boolean } = {}): base is string {
  return typeof base === "string" && base !== "" && base !== "HEAD"
    && base !== "@"
    &&!(allowSlash ? /[\s\\~^:?*\[\]{}]/u : /[\s/\\~^:?*\[\]{}]/u).test(base)
    && !base.startsWith("-") && !base.includes("..");
}

/** Prefer the remote counterpart only for a bare branch, never a revision expression. */
export function anchorBaseRef(base: string, { repoRoot = process.cwd(), env = process.env }: { repoRoot?: string; env?: NodeJS.ProcessEnv } = {}): string {
  if (!isBranchName(base, { allowSlash: true }) || /^(?:origin|refs)\//u.test(base)) return base;
  const gitEnv = gitEnvNoDirOverrides(env);
  const probe = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`], {
    cwd: repoRoot, env: gitEnv, encoding: "utf8",
  });
  if (probe.error) throw probe.error;
  if (probe.status === 0) return `origin/${base}`;
  if (probe.status === 1) return base;
  throw new Error(`cannot anchor diff base ${base}: ${probe.stderr.trim()}`);
}
