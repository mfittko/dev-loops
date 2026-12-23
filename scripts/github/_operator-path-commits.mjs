// Merge precondition `operator_path_commit` (skills/docs/merge-preconditions.md item 18).
import { execFileSync } from "node:child_process";
import { HOOK_COMMIT_SUBJECT } from "@dev-loops/core/github/ask-hook-commit";

export const OPERATOR_PATH_RECOVERY = `operator: rewrite the branch so that each listed commit becomes an operator commit of the same change with the subject "${HOOK_COMMIT_SUBJECT}" (hook paths through loop hook-commit-proposal --lane <kind>-<n>, the merge wrapper with git -C <dir> commit in a terminal), push the rewritten branch, re-run the gate round at the new head, then run the merge wrapper again`;
export const OPERATOR_PATH_EVALUATION_RECOVERY = "call the merge wrapper again; when the same refusal repeats, hand it back";

const GIT_TIMEOUT_MS = 30_000;

// ASCII-only case folding: a case variant checks out into the same file on a case-insensitive file system.
function isProtected(file) {
  const lower = file.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return lower === "scripts/github/merge-pr.mjs" || lower === ".claude/hooks" || lower.startsWith(".claude/hooks/");
}

// An inherited GIT_DIR or GIT_WORK_TREE would point the reads at another repository.
const defaultRunGit = (args, { repoRoot }) => execFileSync("git", args, {
  cwd: repoRoot, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
  encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
});

const quoteAll = (paths) => paths.map((p) => JSON.stringify(p)).join(", ");

/**
 * Returns null, or `{ reason, recovery }` when a non-merge commit of base..head changes a protected path
 * without the operator subject, or a protected path of the base...head diff is in no operator commit.
 * A git failure or timeout is a refusal.
 */
export function resolveOperatorPathRefusal({ base, head, repoRoot, runGit = defaultRunGit }) {
  const git = (...args) => runGit(args, { repoRoot });
  const protectedIn = (output) => output.split("\0").filter(isProtected);
  try {
    const offending = [];
    const approved = new Set();
    // No path-limited walk: history simplification can hide a side-branch commit.
    for (const sha of git("rev-list", "--no-merges", `${base}..${head}`).split("\n").filter(Boolean)) {
      const paths = protectedIn(git("diff-tree", "--root", "--no-commit-id", "-r", "--name-only", "--no-renames", "-z", sha));
      if (paths.length === 0) continue;
      const subject = git("log", "-1", "--no-show-signature", "--format=%s", sha).replace(/\n$/, "");
      if (subject === HOOK_COMMIT_SUBJECT) paths.forEach((p) => approved.add(p));
      else offending.push(`commit ${sha} ${JSON.stringify(subject)} changes ${quoteAll(paths)}`);
    }
    // A change that only a merge commit brings in appears in the net diff and in no listed commit.
    const unapproved = protectedIn(git("diff", "--name-only", "--no-renames", "-z", `${base}...${head}`)).filter((p) => !approved.has(p));
    if (unapproved.length > 0) offending.push(`changed by no operator commit: ${quoteAll(unapproved)}`);
    if (offending.length === 0) return null;
    return { reason: `operator-owned paths in ${base}..${head}: ${offending.join("; ")}`, recovery: OPERATOR_PATH_RECOVERY };
  } catch (error) {
    return { reason: `the operator path commits could not be evaluated: ${error instanceof Error ? error.message : String(error)}`, recovery: OPERATOR_PATH_EVALUATION_RECOVERY };
  }
}
