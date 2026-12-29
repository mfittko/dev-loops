/**
 * Default-branch config reader.
 *
 * Reads the `.devloops` family ONLY from `origin/<defaultBranch>` (`git show`):
 * never the worktree, a PR head, a PR body, an environment variable or a CLI
 * argument. Its callers read trust and validation settings that a PR head must
 * not be able to change.
 */
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { DEVLOOPS_CONFIG_PATHS } from "../lib/gate-config-sources.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";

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

/** Fetch `origin/<branch>` so the read sees the current default branch, not a stale local ref. */
export function defaultFetchOrigin(branch, { repoRoot }, exec = execFileSync) {
  exec("git", ["fetch", "origin", "--", branch], {
    cwd: repoRoot,
    stdio: ["ignore", "ignore", "ignore"],
    timeout: 30000,
    killSignal: "SIGKILL",
    env: { ...gitEnvNoDirOverrides(), GIT_TERMINAL_PROMPT: "0" },
  });
}

/**
 * Read and parse the `.devloops` family from `origin/<defaultBranch>`.
 * Fetches the branch first and refuses (`fetch_failed`) when the fetch fails.
 * Probes the family in loader order and stops at the first file that exists on
 * the branch; an existing file that cannot be read or parsed is `malformed`,
 * never "try the next name".
 * @returns {{ ok: true, parsed: object, defaultBranch: string } | { ok: false, state: string, detail: string, defaultBranch: string|null, noConfigFile?: true }}
 */
export function readDefaultBranchConfig({ repoRoot = process.cwd(), defaultBranch, git = defaultGit, fetchOrigin = defaultFetchOrigin } = {}) {
  const branch = defaultBranch ?? resolveDefaultBranch({ repoRoot, git });
  const refuse = (state, detail, extra) => ({ ok: false, state, detail, defaultBranch: branch, ...extra });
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
      return refuse("malformed", `cannot list ${name} on origin/${branch}`);
    }
    if (listed.trim() === "") continue; // git reports the path absent: try the next name
    try {
      source = git(["show", `origin/${branch}:${name}`], { repoRoot });
    } catch {
      return refuse("malformed", `${name} exists on origin/${branch} but cannot be read`);
    }
    sourceName = name;
    break;
  }
  // `noConfigFile`: the ref exists but carries no family file (an absent block, not an unreadable one).
  if (source === null) return refuse("missing", `no .devloops on origin/${branch}`, { noConfigFile: true });
  let parsed;
  try {
    parsed = (sourceName.endsWith(".json") ? JSON.parse(source) : parseYaml(source)) ?? {};
  } catch {
    return refuse("malformed", `.devloops on origin/${branch} does not parse`);
  }
  return { ok: true, parsed, defaultBranch: branch };
}
