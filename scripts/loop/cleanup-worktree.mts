#!/usr/bin/env node
/**
 * Namespace-scoped post-merge worktree cleanup.
 *
 * Resolves the target worktree (the canonical path via the shared resolver, an
 * explicit path, or the linked worktree that has a given branch checked out),
 * then runs `git worktree remove <path>` + `git worktree prune` from the main
 * checkout (so it never removes the cwd). The --issue, --pr and --path
 * selectors pass `--force`. The automated --branch path does not, so git
 * refuses a dirty, untracked or locked worktree and the removal is skipped.
 *
 * CLEANUP-SAFETY INVARIANT: refuses to remove any path NOT under
 * `tmp/worktrees/dev-loops/`. A hand-made `tmp/worktrees/my-experiment` can
 * never be force-removed by the loop. Branch selection only ever considers
 * linked worktrees, never the main checkout.
 *
 * LEDGER INVARIANT: a target holding any file under `<target>/tmp/gate-findings/`
 * is skipped, so merge-relevant gate evidence always survives the prune.
 *
 * FAIL-SOFT: a git error is logged and reported but does NOT fail the process
 * (exit 0 with a reason) so it never breaks a merge-completion flow. Prints a
 * JSON result to stdout.
 *
 * BRANCH DELETE: the function option `deleteMergedBranch` (the merge wrapper
 * sets it, with `branch` and the merged `headSha`) also runs
 * `git update-ref -d refs/heads/<branch> <headSha>` from the main checkout,
 * only when a fresh `git worktree list` shows no worktree holding the branch
 * and its tip is still `headSha`. The result then carries
 * `branch: { deleted, reason }`; a kept branch or a failed delete keeps `ok`.
 * The CLI never deletes a branch.
 */
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { resolveWorktreePath, WORKTREE_NAMESPACE } from "@dev-loops/core/loop/handoff-envelope";
import { WORKTREE_CLEANUP_TIMEOUT_MS } from "@dev-loops/core/loop/main-checkout-ff";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { gitEnvNoDirOverrides, listWorktreeEntries } from "./_repo-root-resolver.mts";
import { FULL_HEAD_SHA_ERROR, normalizeFullHeadSha } from "../lib/head-sha.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage:
  cleanup-worktree.mjs --repo-root <p> (--issue <n> | --pr <n> | --path <p> | --branch <name>) [--head-sha <sha>]
Remove a loop-owned worktree after merge: git worktree remove + prune
(--force for --issue/--pr/--path; never for --branch).
Refuses any path not under ${WORKTREE_NAMESPACE}/.
Skips a worktree that holds any file under <worktree>/tmp/gate-findings/.
Required:
  --repo-root <p>   Absolute path to the main checkout (git runs here).
  exactly one of:
  --issue <n>       Issue number (resolves the canonical path).
  --pr <n>          PR number (resolves the canonical path).
  --path <p>        Explicit worktree path (must be under the namespace).
  --branch <name>   Branch name: selects the linked worktree (never the main
                    checkout) under the namespace that has it checked out.
                    No match is a skip with a reason. A worktree with
                    uncommitted, non-gitignored changes is skipped too.
Optional:
  --head-sha <sha>  With --branch: remove only when the selected worktree's
                    HEAD equals this full SHA; otherwise skip with a reason.
  -h, --help        Show this help.
Output (stdout, JSON):
  { "ok": bool, "removed": <path>|null, "reason": "<why>" }
  ok is true on success/skip (incl. fail-soft git errors); false ONLY when the
  path is refused for being outside ${WORKTREE_NAMESPACE}/ (removed: null).

${JQ_OUTPUT_USAGE}`.trim();

interface Selection {
  repoRoot: string;
  issue?: number;
  pr?: number;
  path?: string;
  branch?: string;
  headSha?: string;
}

interface Options extends OutputOptions, Selection {}

/** The parsed values before the number and SHA checks. */
type RawOptions = OutputOptions & { repoRoot: string; issue?: string; pr?: string; path?: string; branch?: string; headSha?: string };

interface Git {
  gitCommand: string;
  timeoutMs: number;
  left: () => number;
}

interface Result {
  ok: boolean;
  removed: string | null;
  reason: string;
  branch?: { deleted: boolean; reason: string };
}

/** The fields of an execFileSync error that the skip reasons read. */
interface GitError {
  code?: string;
  signal?: string;
  status?: number;
  stderr?: string | Buffer;
  message?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  "repo-root": { type: "string" },
  issue: { type: "string" },
  pr: { type: "string" },
  path: { type: "string" },
  branch: { type: "string" },
  "head-sha": { type: "string" },
};

export function parseCleanupWorktreeCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const { issue, pr, headSha, ...rest } = parseCommandArgs<RawOptions>(argv, OPTIONS, parseError, { positionalLabel: null });
  const options: Options = rest;
  if (options.help) return options;
  if (issue !== undefined) options.issue = parsePositiveInteger(issue, "--issue", parseError);
  if (pr !== undefined) options.pr = parsePositiveInteger(pr, "--pr", parseError);
  if (headSha !== undefined) {
    const fullSha = normalizeFullHeadSha(headSha);
    if (fullSha === null) throw parseError(FULL_HEAD_SHA_ERROR);
    options.headSha = fullSha;
  }
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  const selectors = [options.issue, options.pr, options.path, options.branch].filter((v) => v !== undefined);
  if (selectors.length === 0) throw parseError("One of --issue, --pr, --path, or --branch is required");
  if (selectors.length > 1) throw parseError("Provide exactly one of --issue, --pr, --path, or --branch");
  if (options.headSha !== undefined && options.branch === undefined) throw parseError("--head-sha requires --branch");
  return options;
}

/**
 * True when `target` is at or under `<repoRoot>/tmp/worktrees/dev-loops/`.
 * Canonicalizes (realpath) every side first: a purely lexical prefix check is
 * bypassable when the namespace dir (or a parent) is a symlink pointing outside
 * the repo — `git worktree remove --force` would then delete outside the repo.
 * Two checks close that hole: (1) the resolved namespace must still live inside
 * the resolved repo-root, and (2) the resolved target must live inside the
 * resolved namespace.
 */
const within = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);

function isUnderNamespace(target: string, repoRoot: string) {
  const realRoot = realpathNearestExisting(repoRoot);
  const nsRoot = realpathNearestExisting(path.join(repoRoot, WORKTREE_NAMESPACE));
  const real = realpathNearestExisting(target);
  // Namespace must resolve inside the repo (refuses a symlinked-out namespace),
  // and the target must resolve inside that namespace.
  return within(nsRoot, realRoot) && within(real, nsRoot);
}

// Every cleanup git call drops GIT_DIR/GIT_WORK_TREE so it targets the repo
// listWorktreeEntries enumerated, and is bounded by the remaining budget so a hung git
// cannot block the merge flow that runs the cleanup.
const gitOptions = (timeoutMs: number): ExecFileSyncOptionsWithStringEncoding => ({ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnvNoDirOverrides(), timeout: timeoutMs });

// execFileSync kills a call that outlives its timeout with SIGTERM.
const timedOut = (err: GitError) => err?.code === "ETIMEDOUT" || err?.signal === "SIGTERM";

/**
 * The LINKED worktree entry under the namespace that has `branch` checked
 * out, or null. The first porcelain entry is the main checkout (or a bare
 * repo) and is never a candidate.
 */
function findLinkedWorktreeForBranch(root: string, branch: string, gitCommand: string, timeoutMs: number) {
  const options = { gitCommand, timeout: timeoutMs };
  // A porcelain entry always starts with its path.
  const entries = listWorktreeEntries(root, options) as { path: string; head?: string; branch?: string }[];
  return entries.slice(1).find((e) => e.branch === `refs/heads/${branch}` && isUnderNamespace(e.path, root)) ?? null;
}

/**
 * Skip reason when `<target>/tmp/gate-findings/` holds any non-directory entry
 * at any depth, else null. Only a missing dir (ENOENT, ENOTDIR) counts as no
 * ledger; any other read error counts as a ledger present.
 */
function gateFindingsLedgerSkipReason(ledgerDir: string) {
  try {
    const present = readdirSync(ledgerDir, { recursive: true, withFileTypes: true }).some((e) => !e.isDirectory());
    return present ? `skipped: ${ledgerDir} holds gate findings ledgers` : null;
  } catch (error) {
    const err = error as GitError;
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    return `skipped: cannot read ${ledgerDir} (${err?.code ?? err?.message}); treating it as holding gate findings ledgers`;
  }
}

/**
 * Skip reason when `target` has tracked or untracked non-ignored changes, else
 * null. A failed status call also skips (fail safe).
 */
function dirtyTreeSkipReason(target: string, gitCommand: string, timeoutMs: number) {
  try {
    const status = execFileSync(gitCommand, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], { ...gitOptions(timeoutMs), cwd: target });
    return status.trim() === "" ? null : `skipped: ${target} has uncommitted changes`;
  } catch (error) {
    const err = error as GitError;
    if (timedOut(err)) {
      return `skipped: git status of ${target} timed out; treating it as having uncommitted changes`;
    }
    const detail = (err.stderr ?? err.message ?? "").toString().trim();
    return `skipped: cannot read git status of ${target} (${detail}); treating it as having uncommitted changes`;
  }
}

/**
 * Deletes `refs/heads/<branch>` only while no worktree has it checked out and
 * its tip is still `headSha` (the old-value argument makes the delete a
 * compare-and-swap). Never throws; a kept branch carries its cause.
 */
function deleteBranchAtHead(root: string, branch: string | undefined, headSha: string | undefined, gitCommand: string, left: () => number) {
  const kept = (reason: string) => ({ deleted: false, reason });
  if (!branch || !headSha) return kept("skipped: no branch and merged head SHA");
  const ref = `refs/heads/${branch}`;
  const detail = (error: unknown) => {
    const err = error as GitError;
    return (err.stderr || err.message || "").toString().trim();
  };
  const git = (args: string[]) => execFileSync(gitCommand, args, { ...gitOptions(left()), cwd: root });
  const failed = (err: unknown) => kept(`git could not delete ${ref} (${detail(err)}); recovery: run \`git update-ref -d ${ref} ${headSha}\` from the main checkout`);
  let holder;
  // shortcut: a worktree mid-rebase or mid-bisect lists as detached and is not seen as a holder; extend this check if that case loses work.
  try {
    const options = { gitCommand, timeout: left() };
    holder = listWorktreeEntries(root, options).find((e) => e.branch === ref);
  } catch (err) {
    return kept(`skipped: cannot list worktrees (${detail(err)})`);
  }
  if (holder) return kept(`kept: ${holder.path} has ${branch} checked out`);
  let tip;
  try {
    tip = git(["rev-parse", "--verify", "--quiet", ref]).trim();
  } catch (err) {
    // --verify --quiet exits 1 with no output for a missing ref.
    return (err as GitError).status === 1 && !(err as GitError).stderr ? kept(`skipped: no local branch ${branch}`) : failed(err);
  }
  if (tip !== headSha) return kept(`kept: ${ref} is at ${tip}, not the merged head ${headSha}`);
  try {
    git(["update-ref", "-d", ref, headSha]);
  } catch (err) {
    return failed(err);
  }
  return { deleted: true, reason: "deleted" };
}

/**
 * `protectedPaths` are paths the calling process runs from (its cwd, its own
 * script file); a target containing any of them is skipped. `headSha` (branch
 * selector only) must equal the selected worktree's HEAD, so a worktree with
 * unpushed local commits or a foreign checkout of the same branch name stays.
 * `deleteMergedBranch` is set only by a caller that holds proof that `headSha`
 * is merged; the result then carries `branch`.
 */
export function cleanupWorktree(
  { deleteMergedBranch = false, ...options }: Selection & { deleteMergedBranch?: boolean; protectedPaths?: string[] },
  { gitCommand = "git", timeoutMs = WORKTREE_CLEANUP_TIMEOUT_MS }: { gitCommand?: string; timeoutMs?: number } = {},
): Result {
  // One budget for the whole cleanup, as the former hook path bounded it: each
  // git call gets only the time left, so hung calls cannot add up.
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const result = removeWorktree(options, { gitCommand, timeoutMs, left });
  if (!deleteMergedBranch) return result;
  return { ...result, branch: deleteBranchAtHead(path.resolve(options.repoRoot), options.branch, options.headSha, gitCommand, left) };
}

function removeWorktree(
  { repoRoot, issue, pr, path: explicitPath, branch, headSha, protectedPaths = [] }: Selection & { protectedPaths?: string[] },
  { gitCommand, timeoutMs, left }: Git,
): Result {
  const root = path.resolve(repoRoot);

  let target;
  if (branch !== undefined) {
    let entry;
    try {
      entry = findLinkedWorktreeForBranch(root, branch, gitCommand, left());
    } catch (error) {
      const err = error as GitError;
      if (timedOut(err)) {
        return { ok: true, removed: null, reason: `skipped: git worktree list timed out within the ${timeoutMs} ms cleanup budget` };
      }
      const detail = (err.stderr ?? err.message ?? "").toString().trim();
      return { ok: true, removed: null, reason: `git error (non-fatal): ${detail}` };
    }
    if (entry === null) {
      return {
        ok: true,
        removed: null,
        reason: `skipped: no linked worktree under ${WORKTREE_NAMESPACE}/ has branch ${branch} checked out`,
      };
    }
    if (headSha !== undefined && entry.head !== headSha) {
      return {
        ok: true,
        removed: null,
        reason: `skipped: ${entry.path} HEAD ${entry.head ?? "unknown"} does not match the merged head ${headSha}`,
      };
    }
    target = entry.path;
  } else if (explicitPath !== undefined) {
    target = path.resolve(root, explicitPath);
  } else {
    const kind = issue !== undefined ? "issue" : "pr";
    const number = issue !== undefined ? issue : pr;
    target = resolveWorktreePath({ repoRoot: root, kind, number });
  }

  // Cleanup-safety invariant: only ever remove loop-owned worktrees.
  if (!isUnderNamespace(target, root)) {
    return {
      ok: false,
      removed: null,
      reason: `refused: ${target} is not under ${WORKTREE_NAMESPACE}/`,
    };
  }

  const realTarget = realpathNearestExisting(target);
  const inside = protectedPaths.find((p) => within(realpathNearestExisting(p), realTarget));
  if (inside !== undefined) {
    return { ok: true, removed: null, reason: `skipped: ${inside} is inside ${target}` };
  }

  const ledgerSkip = gateFindingsLedgerSkipReason(path.join(target, "tmp", "gate-findings"));
  if (ledgerSkip !== null) {
    return { ok: true, removed: null, reason: ledgerSkip };
  }

  // The automated --branch path runs after every merge with no operator in the
  // loop, so it must never discard uncommitted work. The status pre-check gives
  // a readable reason; removing without --force makes git's own refusal
  // (dirty, untracked, locked) the backstop. Gitignored content (tmp/) does not
  // show in --porcelain and git removes it without --force.
  if (branch !== undefined) {
    const dirtySkip = dirtyTreeSkipReason(target, gitCommand, left());
    if (dirtySkip !== null) return { ok: true, removed: null, reason: dirtySkip };
  }

  const removeArgs = branch !== undefined ? ["worktree", "remove", target] : ["worktree", "remove", "--force", target];
  const prune = () => {
    try {
      execFileSync(gitCommand, ["worktree", "prune"], { ...gitOptions(left()), cwd: root });
    } catch { /* fail-soft: a failed prune leaves stale admin entries only */ }
  };
  try {
    execFileSync(gitCommand, removeArgs, { ...gitOptions(left()), cwd: root });
  } catch (error) {
    const err = error as GitError;
    // Fail-soft: never break a merge-completion flow on a git error.
    if (timedOut(err)) {
      // A killed remove may have deleted part of the tree. Prune is skipped so
      // the admin entry survives, and the reason says the state is unknown.
      return { ok: true, removed: null, reason: `git worktree remove ${target} timed out within the ${timeoutMs} ms cleanup budget; worktree state unknown, it may be partially removed` };
    }
    prune();
    const detail = (err.stderr ?? err.message ?? "").toString().trim();
    if (branch !== undefined) {
      return { ok: true, removed: null, reason: `skipped: git did not remove ${target} without --force: ${detail}` };
    }
    return { ok: true, removed: null, reason: `git error (non-fatal): ${detail}` };
  }
  prune();

  return { ok: true, removed: target, reason: "removed" };
}

const SHELL: CommandShell<Options, Result> = {
  usage: `${USAGE}\n`,
  parse: parseCleanupWorktreeCliArgs,
  operate: (options) => cleanupWorktree(options),
  formatError: formatCliError,
  // FAIL-SOFT contract (see file header): a parsed command exits 0 even when `ok:false` (path
  // refused), so it never breaks a merge-completion caller. Only a falsy `--silent --jq` predicate
  // keeps exit 1.
  exitCode: (_result, options, code) => (code === 1 && !(options.silent && options.jq !== undefined) ? 0 : code),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
