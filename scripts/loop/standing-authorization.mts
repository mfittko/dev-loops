/**
 * Default-branch config reader.
 *
 * Reads the `.devloops` family ONLY from `origin/<defaultBranch>` (`git show`):
 * never the worktree, a PR head, a PR body, an environment variable or a CLI
 * argument. Its callers read trust and validation settings that a PR head must
 * not be able to change.
 */
import { execFileSync } from "node:child_process";
import { parseConfigContent } from "@dev-loops/core/config";

import { DEVLOOPS_CONFIG_PATHS } from "../lib/gate-config-sources.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { defaultFetchOrigin } from "./_fetch-origin.mts";

function defaultGit(args, { repoRoot }) {
  return execFileSync("git", args, { cwd: repoRoot, env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 }).toString();
}

/** Default branch name from `refs/remotes/origin/HEAD`, else null (never a guessed name). */
function resolveDefaultBranch({ repoRoot = process.cwd(), git = defaultGit } = {}) {
  try {
    const prefix = "refs/remotes/origin/";
    const ref = git(["symbolic-ref", "refs/remotes/origin/HEAD"], { repoRoot }).trim();
    return ref.startsWith(prefix) && ref.length > prefix.length ? ref.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

/**
 * Read and parse the `.devloops` family from `origin/<defaultBranch>`.
 * Fetches the branch first and refuses (`fetch_failed`) when the fetch fails.
 * Probes the family in loader order and stops at the first file that exists on
 * the branch; an existing file that cannot be read or parsed is `malformed`,
 * never "try the next name".
 * @returns {{ ok: true, parsed: object, defaultBranch: string, sourceName: string } |{ ok: false, state: string, detail: string, defaultBranch: string|null, sourceName?: string, noConfigFile?: true }} `sourceName` is set on a `malformed` refusal.
 */
export function readDefaultBranchConfig({ repoRoot = process.cwd(), defaultBranch, git = defaultGit, fetchOrigin = defaultFetchOrigin } = {}) {
  const branch = defaultBranch ?? resolveDefaultBranch({ repoRoot, git });
  // `any` keeps the return type open: callers read `parsed`, `state` and `detail` without a discriminant.
  const refuse = (state, detail, extra?: any) => ({ ok: false, state, detail, defaultBranch: branch, ...extra });
  if (!branch) return refuse("default_branch_unresolved", "refs/remotes/origin/HEAD is unset; refusing to guess the default branch");
  try {
    fetchOrigin(branch, { repoRoot });
  } catch {
    return refuse("fetch_failed", `git fetch origin ${branch} failed; cannot trust the local origin/${branch} ref`);
  }
  try {
    git(["rev-parse", "--verify", "--quiet", `origin/${branch}^{commit}`], { repoRoot });
  } catch {
    return refuse("missing", `no .devloops on origin/${branch} (ref absent)`, { refAbsent: true });
  }
  let source = null;
  let sourceName = null;
  for (const name of DEVLOOPS_CONFIG_PATHS) {
    let listed;
    try {
      listed = git(["ls-tree", "--full-tree", "--name-only", `origin/${branch}`, "--", name], { repoRoot });
    } catch {
      return refuse("malformed", `cannot list ${name} on origin/${branch}`, { sourceName: name });
    }
    if (listed.trim() === "") continue; // git reports the path absent: try the next name
    try {
      source = git(["show", `origin/${branch}:${name}`], { repoRoot });
    } catch {
      return refuse("malformed", `${name} exists on origin/${branch} but cannot be read`, { sourceName: name });
    }
    sourceName = name;
    break;
  }
  // `noConfigFile`: the ref exists but carries no family file (an absent block, not an unreadable one).
  if (source === null) return refuse("missing", `no .devloops on origin/${branch}`, { noConfigFile: true });
  let parsed;
  try {
    parsed = parseConfigContent(source, sourceName);
  } catch (error: any) {
    const shape = error.code === "EMPTY_FILE" || error.code === "NOT_AN_OBJECT";
    return refuse("malformed", `${sourceName} on origin/${branch} ${shape ? "is not a mapping" : "does not parse"}`, { sourceName });
  }
  return { ok: true, parsed, defaultBranch: branch, sourceName };
}
