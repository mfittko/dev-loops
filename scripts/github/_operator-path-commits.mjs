// Merge precondition `operator_path_commit` (skills/docs/merge-preconditions.md item 18).
import { execFileSync } from "node:child_process";
import os from "node:os";
import { HOOK_COMMIT_SUBJECT } from "@dev-loops/core/github/ask-hook-commit";

export const OPERATOR_PATH_RECOVERY = `operator: rewrite the branch so that each listed commit or path change becomes an operator commit of the same change with the subject "${HOOK_COMMIT_SUBJECT}" (hook paths and the merge wrapper through loop hook-commit-proposal --lane <kind>-<n>), push the rewritten branch, re-run the gate round at the new head, then run the merge wrapper again`;
export const OPERATOR_PATH_BASE_RECOVERY = `${OPERATOR_PATH_RECOVERY}; for a path that a merge of the default branch brings in, build the branch again from the PR base, take each listed path in the merge commit exactly as the default branch has it when that branch changed it and otherwise exactly as the PR base has it, and put every further difference into an operator commit on top`;
export const OPERATOR_PATH_EVALUATION_RECOVERY = "call the merge wrapper again; when the same refusal repeats, hand it back";

const GIT_TIMEOUT_MS = 30_000;

// ASCII-only case folding: a case variant checks out into the same file on a case-insensitive file system.
function isProtected(file) {
  const lower = file.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return lower === "scripts/github/merge-pr.mjs" || lower === ".claude/hooks" || lower.startsWith(".claude/hooks/");
}

// An inherited GIT_DIR or GIT_WORK_TREE would point the reads at another repository.
// A local replace ref or graft would change the subject or the ancestry that the check reads.
// GIT_ADVICE keeps the graft-file hint out of refusal reasons; a credential prompt would wait out the timeout.
const defaultRunGit = (args, { repoRoot }) => execFileSync("git", args, {
  cwd: repoRoot,
  env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull, GIT_ADVICE: "0", GIT_TERMINAL_PROMPT: "0" },
  encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
});

const quoteAll = (paths) => paths.map((p) => JSON.stringify(p)).join(", ");

/**
 * Returns null, or `{ reason, recovery }` when a non-merge commit of base..head changes a protected path
 * without the operator subject, or a protected path of the base...head diff is in no operator commit.
 * For a base other than `origin/<default branch>`, commits on the remote default branch are skipped, and a
 * path that the default branch changed passes with the content and mode of the newest such commit in head.
 * A git failure or timeout is a refusal.
 */
export function resolveOperatorPathRefusal({ base, head, repoRoot, runGit = defaultRunGit }) {
  const git = (...args) => runGit(args, { repoRoot });
  const protectedIn = (output) => output.split("\0").filter(isProtected);
  const changed = (...range) => protectedIn(git("diff", "--name-only", "--no-renames", "-z", ...range));
  // Both rules. `upstream` is the fetched default-branch SHA, only for a PR into another base.
  const evaluate = (upstream) => {
    const offending = [];
    const approved = new Set();
    // No path-limited walk: history simplification can hide a side-branch commit.
    const exclude = upstream ? [`^${upstream}`] : [];
    for (const sha of git("rev-list", "--no-merges", `${base}..${head}`, ...exclude).split("\n").filter(Boolean)) {
      const paths = protectedIn(git("diff-tree", "--root", "--no-commit-id", "-r", "--name-only", "--no-renames", "-z", sha));
      if (paths.length === 0) continue;
      const subject = git("log", "-1", "--no-show-signature", "--format=%s", sha).replace(/\n$/, "");
      if (subject === HOOK_COMMIT_SUBJECT) paths.forEach((p) => approved.add(p));
      else offending.push(`commit ${sha} ${JSON.stringify(subject)} changes ${quoteAll(paths)}`);
    }
    // A change that only a merge commit brings in appears in the net diff and in no listed commit.
    let unapproved = changed(`${base}...${head}`).filter((p) => !approved.has(p));
    if (upstream && unapproved.length > 0) {
      const merged = git("merge-base", upstream, head).trim();
      const brought = new Set(changed(`${base}...${merged}`));
      const differs = new Set(changed(merged, head));
      unapproved = unapproved.filter((p) => !brought.has(p) || differs.has(p));
    }
    if (unapproved.length > 0) offending.push(`changed by no operator commit: ${quoteAll(unapproved)}`);
    if (offending.length === 0) return null;
    return { reason: `operator-owned paths in ${base}..${head}: ${offending.join("; ")}`, recovery: upstream ? OPERATOR_PATH_BASE_RECOVERY : OPERATOR_PATH_RECOVERY };
  };
  try {
    const refusal = evaluate();
    if (!refusal) return null;
    // The remote answers, so no local ref can widen the skip. The pattern also matches a branch such as `x/HEAD`.
    const answer = git("ls-remote", "--symref", "origin", "HEAD").split("\n")
      .map((line) => line.split("\t")).filter(([, ref]) => ref === "HEAD").map(([value]) => value);
    const branch = answer.map((v) => /^ref: refs\/heads\/(.+)$/.exec(v)?.[1]).find(Boolean);
    const sha = answer.find((v) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v));
    if (!branch || !sha) throw new Error("git ls-remote --symref origin HEAD named no default branch and commit");
    if (base === `origin/${branch}`) return refusal;
    git("fetch", "--no-tags", "--no-write-fetch-head", "origin", sha);
    return evaluate(sha);
  } catch (error) {
    return { reason: `the operator path commits could not be evaluated: ${error instanceof Error ? error.message : String(error)}`, recovery: OPERATOR_PATH_EVALUATION_RECOVERY };
  }
}
