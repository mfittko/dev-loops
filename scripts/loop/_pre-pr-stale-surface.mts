/**
 * The stale-surface sweep of the full pre-PR review (PRE-PR-STALE-SURFACE-SWEEP): the deterministic scan over `base...HEAD`, plus the PR body versus linked issue comparison. The scan
 * writes nothing. The hits are advisory input to the reviewer; the record writer never refuses on them (ADR 4077).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { detectRepoSlug } from "@dev-loops/core/github/repo-slug";
import { diffPrBodyAgainstIssue } from "@dev-loops/core/loop/issue-refinement-artifact";
import { collectStaleSurface } from "@dev-loops/core/loop/stale-surface-hits";
import { fetchIssueBody } from "./_issue-refinement-reader.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";

// `git diff baseline..head`; with `ownPaths` the cumulative diff limited to those paths.
const rangeCommand = (flags: string[], baseline: string, head: string, ownPaths?: string[] | null) => ["diff", ...flags, `${baseline}..${head}`, ...(ownPaths ? ["--", ...ownPaths.map((file) => `:(top,literal)${file}`)] : [])];

// Tracked-file hits of the sentences and identifiers the range removed, grepped at the candidate head.
// A git failure throws (fail closed), including a missing baseline or head object. The diff and grep
// formats are pinned so operator git config (prefix, color, external diff, textconv, algorithm, renames, path quoting, submodules, diff.orderFile via -O/dev/null, relative paths via --no-relative, hunk merging via --inter-hunk-context=0) cannot blank the check.
export function gitStaleSurfaceHits(worktreeArg: string, baseline: string, head: string, ownPaths?: string[] | null) {
  // Run from the top level so a subdirectory --worktree cannot scope the diff or grep to that subtree.
  const top = spawnSync("git", ["-C", worktreeArg, "rev-parse", "--show-toplevel"], { encoding: "utf8", env: gitEnvNoDirOverrides() });
  if (top.status !== 0 || !top.stdout.trim()) throw new Error(`git rev-parse --show-toplevel failed in ${worktreeArg}: ${top.stderr.trim()}; the stale-surface check cannot locate the repository`);
  const worktree = top.stdout.trim();
  const git = (...args: string[]) => spawnSync("git", ["-C", worktree, "-c", "core.quotePath=false", ...args], { encoding: "utf8", env: gitEnvNoDirOverrides(), maxBuffer: 64 * 1024 * 1024 });
  for (const rev of [baseline, head]) {
    const exists = git("cat-file", "-e", `${rev}^{commit}`);
    if (exists.status !== 0) throw new Error(`git cat-file ${rev} failed in ${worktree}: ${exists.stderr.trim()}; the stale-surface check cannot read the delta range`);
  }
  const diff = git(...rangeCommand(["-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--diff-algorithm=myers", "--no-renames", "-O/dev/null", "--no-relative", "--ignore-submodules=none", "--submodule=short", "--inter-hunk-context=0"], baseline, head, ownPaths));
  if (diff.status !== 0) throw new Error(`git diff ${baseline}..${head} failed in ${worktree}: ${diff.stderr.trim()}; the stale-surface check cannot read the delta range`);
  const grep = (needle: string, { word }: { word?: boolean }) => {
    const out = git("grep", "-n", "-I", "--full-name", "-F", "--no-color", "--no-recurse-submodules", ...(word ? ["-w"] : []), "-e", needle, head);
    if (out.status === 1) return [];
    if (out.status !== 0) throw new Error(`git grep failed in ${worktree} (exit ${out.status}): ${out.stderr.trim()}`);
    const rows = out.stdout.split("\n").filter(Boolean);
    const hits = rows.flatMap((row) => {
      const match = /^[^:]*:(.+?):(\d+):/u.exec(row);
      return match ? [{ file: match[1], line: Number(match[2]) }] : [];
    });
    if (rows.length > 0 && hits.length === 0) throw new Error(`git grep output could not be parsed in ${worktree}: the stale-surface check fails closed`);
    return hits;
  };
  return collectStaleSurface({ diffText: diff.stdout, grep });
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnvNoDirOverrides() }).trim();

function readIssueBodyFromGitHub({ cwd, issue }: { cwd: string; issue?: number | string }) {
  const repo = detectRepoSlug(cwd);
  if (!repo) throw new Error("cannot resolve the repository slug for --issue; the PR body comparison fails closed");
  // cast: a scan with a PR body file has an issue number.
  return fetchIssueBody({ repo, issue: issue as number });
}

/**
 * Scan `merge-base(base, HEAD)..HEAD` and, with a linked issue, compare the PR body file with the issue body.
 * Any git or read error throws (fail closed).
 */
export async function scanPrePrStaleSurface({ cwd, base, bodyFile, issue, staleSurface = gitStaleSurfaceHits, readIssueBody = readIssueBodyFromGitHub, head = git(cwd, ["rev-parse", "HEAD"]) }: { cwd: string; base: string; bodyFile?: string | null; issue?: number | string; staleSurface?: typeof gitStaleSurfaceHits; readIssueBody?: typeof readIssueBodyFromGitHub; head?: string }) {
  const baseline = git(cwd, ["merge-base", base, head]);
  if (baseline === head) throw new Error(`empty scan range: merge-base of ${base} and HEAD is HEAD, nothing to scan (PRE-PR-STALE-SURFACE-SWEEP fails closed)`);
  const found = staleSurface(cwd, baseline, head);
  const staleSurfaceHits: { kind: string; needle: string; file: string; line: number; site: string }[] = [...found.hits];
  if (bodyFile) {
    const issueBody = await readIssueBody({ cwd, issue });
    staleSurfaceHits.push(...diffPrBodyAgainstIssue({ prBody: readFileSync(bodyFile, "utf8"), issueBody }));
  }
  return { ok: true, head, base, staleSurfaceHits, staleSurfaceTruncated: found.truncated === true, truncatedNeedles: found.truncatedNeedles ?? [] };
}
