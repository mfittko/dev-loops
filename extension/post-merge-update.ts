import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from '@dev-loops/core/cli/primitives';
import type { ExtensionHarnessAdapter, HarnessContext, HarnessExecResult } from './harness-types.ts';
import {
  TARGET_REPO_SLUG,
  trimToNull,
  normalizeGitHubRepoSlug,
  isMergeCapableCommand,
  isGhPrReadyCommand,
  extractPrNumberFromGhPrReady,
  extractRepoFlagFromGhPrReady,
  extractPrNumberFromGhPrMergeAnywhere,
  extractRepoFlagFromGhPrMergeAnywhere,
  deriveInManagedRepo,
  explicitRepoProvenForeign,
  isCleanRepoSlug,
  DEVLOOPS_CONFIG_VARIANTS,
} from '@dev-loops/core/loop/bash-command-classify';
import { parseMainWorktreePath } from '@dev-loops/core/loop/worktree-guard';
import {
  buildWorktreeCleanupCommand,
  buildPostMergeActionsCommand,
  WORKTREE_CLEANUP_TIMEOUT_MS,
  MAIN_CHECKOUT_FF_FETCH_TIMEOUT_MS,
  MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS,
  POST_MERGE_ACTIONS_TIMEOUT_MS,
  syncMainCheckout,
} from '@dev-loops/core/loop/main-checkout-ff';

// The bash-command classifiers now live in `@dev-loops/core/loop/bash-command-classify` so the
// Pi extension and the Claude Code Bash hook share one source of truth. Re-export them here so
// existing importers (and tests) that reference them from this module keep resolving.
export {
  TARGET_REPO_SLUG,
  normalizeGitHubRepoSlug,
  isMergeCapableCommand,
  isGhPrReadyCommand,
  extractPrNumberFromGhPrReady,
  extractRepoFlagFromGhPrReady,
};

// Neutral event shapes the post-merge hook reads. The harness adapter forwards the
// harness-native event object through unchanged; these capture only the fields used here.
type ToolResultLike = { toolName?: string; input?: { command?: unknown } | null; isError?: boolean };
type UserBashLike = { command: string; cwd: string };
type UserBashResultLike = {
  result: {
    output: string;
    exitCode: number | undefined;
    cancelled: boolean;
    truncated: boolean;
  };
};

export const POST_MERGE_UPDATE_COMMAND = 'pi update git:github.com/mfittko/dev-loops';
// The toolchain path comes from this module, not the guarded repo's cwd, which may hold no scripts/.
export const PRE_PR_READY_GATE_SCRIPT = `node ${shellQuote(fileURLToPath(new URL('../scripts/loop/pre-pr-ready-gate.mjs', import.meta.url)))}`;

const MERGE_COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const POST_MERGE_UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
const REPO_RESOLUTION_TIMEOUT_MS = 5_000;
const PR_READY_GATE_TIMEOUT_MS = 30_000;

type RepoContext = {
  repoRoot: string | null;
  repoSlug: string | null;
  // A positive operator marker can require refusal but cannot authorize using an unverified root.
  inManagedContext: boolean;
};

type RunCommandArgs = {
  command: string;
  cwd?: string;
  timeout?: number;
};

type RunCommandResult = HarnessExecResult;

type PostMergeUpdateHookState = {
  pendingPostMergeUpdate: boolean;
  updateInFlight: boolean;
  pendingRepoRoot: string | null;
  pendingPrNumber: number | null;
  // Set on ANY successful merge-capable command in ANY repo (not slug-gated like
  // pendingPostMergeUpdate, which only tracks the dev-loops self-update flow):
  // postMerge.actions (#1457) is a consumer-repo opt-in feature, so it must run
  // for the repo that merged regardless of its slug.
  pendingPostMergeActionsRoot: string | null;
};

type CreatePostMergeUpdateHookOptions = {
  exec?: ExtensionHarnessAdapter['exec'];
  resolveRepoContext?: (cwd: string) => Promise<RepoContext>;
  runCommand?: (args: RunCommandArgs) => Promise<RunCommandResult>;
};

function buildShellOutput(result: Pick<RunCommandResult, 'stdout' | 'stderr'>): string {
  const stdout = `${result.stdout ?? ''}`.trimEnd();
  const stderr = `${result.stderr ?? ''}`.trimEnd();
  if (stdout && stderr) {
    return `${stdout}\n${stderr}`;
  }
  return stdout || stderr;
}

function buildFailureSummary(result: Pick<RunCommandResult, 'stdout' | 'stderr' | 'code' | 'killed'>): string {
  return trimToNull(result.stderr)
    ?? trimToNull(result.stdout)
    ?? (result.killed
      ? 'command was killed before completing'
      : (typeof result.code === 'number' ? `exit code ${result.code}` : 'exit code unavailable'));
}

function getBashCommandFromToolResult(event: ToolResultLike | null | undefined): string | null {
  if (!event || event.toolName !== 'bash') {
    return null;
  }
  const command = event.input?.command;
  return typeof command === 'string' ? command : null;
}

function notify(ctx: Pick<HarnessContext, 'hasUI' | 'ui'>, message: string, level: 'info' | 'warning' | 'error' = 'info'): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  }
}

function statCheckoutEntry(filePath: string): fs.Stats | undefined {
  const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
  return entry?.isSymbolicLink() ? fs.statSync(filePath) : entry;
}

function inspectCheckout(repoRoot: string, cwd: string, strict: boolean): {
  realCwd: string; dev: number; ino: number; gitBoundary: fs.Stats; inManagedContext: boolean;
} | null {
  const realCwd = fs.realpathSync.native(cwd);
  // Use the nearest on-disk boundary, including the .git file in a linked worktree.
  let gitBoundary: fs.Stats;
  for (let dir = realCwd; ; dir = path.dirname(dir)) {
    const entry = statCheckoutEntry(path.join(dir, '.git'));
    if (entry) {
      if (dir !== repoRoot || !(entry.isDirectory() || entry.isFile())) return null;
      gitBoundary = entry;
      break;
    }
    if (dir === repoRoot || dir === path.dirname(dir)) return null;
  }
  const { dev, ino } = fs.statSync(repoRoot);
  const inManagedContext = inspectManagedMarker(repoRoot, strict);
  return inManagedContext === null ? null : { realCwd, dev, ino, gitBoundary, inManagedContext };
}

function inspectManagedMarker(repoRoot: string, strict: boolean): boolean | null {
  let inManagedContext = false;
  for (const ext of DEVLOOPS_CONFIG_VARIANTS) {
    try {
      const entry = statCheckoutEntry(path.join(repoRoot, `.devloops${ext}`));
      if (!entry) continue;
      if (!entry.isFile() && strict) return null;
      inManagedContext = true;
    } catch (error) {
      // A broken secondary entry must not erase a verified checkout for operator hooks.
      if (strict) throw error;
    }
  }
  return inManagedContext;
}

// Let Git enforce ownership with its protected config. Only after discovery
// succeeds, read the checked-out .git entry explicitly with ambient config
// disabled, so even local include selection cannot depend on an ambient origin.
// Bound stdout before Pi buffers it; preserve Git's failure status through the pipe.
const MAX_ORIGIN_PROBE_BYTES = 16 * 1024;
const GIT_PROBE_ENV = 'env -u GIT_CONFIG -u GIT_DIR -u GIT_COMMON_DIR -u GIT_WORK_TREE -u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS';
const LOCAL_GIT = `${GIT_PROBE_ENV} GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git --git-dir=.git --work-tree=.`;
const ORIGIN_PROBE = `set -o pipefail; (${GIT_PROBE_ENV} git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel`
  + ` && ${LOCAL_GIT} config --type=path --show-scope --show-origin --null --get-regexp '^(remote\\.origin\\.url|include\\.path|includeif\\..*\\.path)$')`
  + ` 2>/dev/null | head -c ${MAX_ORIGIN_PROBE_BYTES + 1}`;

function originCandidate(output: string, repoRoot: string) {
  if (Buffer.byteLength(output) > MAX_ORIGIN_PROBE_BYTES) return null;
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.length === 0 || fields.length % 3 !== 0) return null;
  const [commonDir, gitDir, topLevel, scope, ...extra] = fields[0].split('\n');
  if (extra.length || !path.isAbsolute(commonDir) || !gitDir || !path.isAbsolute(gitDir)
    || !topLevel || !path.isAbsolute(topLevel) || fs.realpathSync.native(topLevel) !== repoRoot) return null;
  fields[0] = scope;
  const local: string[] = [];
  const worktree: string[] = [];
  // An absent or origin-less input can change which URL wins without modifying its source.
  const paths = new Map([
    [path.join(commonDir, 'config'), false],
    [path.join(gitDir, 'config.worktree'), false],
    [path.join(gitDir, 'commondir'), false],
  ]);
  const trackOptional = (file: string) => {
    if (!paths.has(file)) paths.set(file, false);
  };
  for (let i = 0; i < fields.length; i += 3) {
    const [scope, source, entry] = fields.slice(i, i + 3);
    if (!source.startsWith('file:') || (scope !== 'local' && scope !== 'worktree')) return null;
    const file = source.slice('file:'.length);
    const separator = entry.indexOf('\n');
    if (!file || separator === -1) return null;
    const key = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    // Keep Git's pathname semantics, including symlinks before `..` in relative includes.
    const sourcePath = path.isAbsolute(file) ? file : `${repoRoot}${path.sep}${file}`;
    paths.set(sourcePath, true);
    if (key === 'remote.origin.url') {
      (scope === 'worktree' ? worktree : local).push(value);
    } else if (key === 'include.path' || (key.startsWith('includeif.') && key.endsWith('.path'))) {
      if (!value) return null;
      trackOptional(path.isAbsolute(value) ? value : `${path.dirname(sourcePath)}${path.sep}${value}`);
      if (key.startsWith('includeif.onbranch:')) trackOptional(path.join(gitDir, 'HEAD'));
    } else {
      return null;
    }
  }
  const effective = worktree.length > 0 ? worktree : local;
  const slug = effective.length === 1 ? normalizeGitHubRepoSlug(effective[0]) : null;
  return slug ? { slug, paths, topLevel } : null;
}

function originSourceSnapshot(file: string, required: boolean) {
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const stat = entry?.isSymbolicLink() ? fs.statSync(file, { bigint: true, throwIfNoEntry: false }) : entry;
  // Optional selector paths are compared by metadata only; Git may not have opened them.
  if (required && !stat?.isFile()) throw new Error('Git origin source is missing or not a regular file');
  return stat;
}

export async function probeRepoContext(
  exec: ExtensionHarnessAdapter['exec'],
  cwd: string,
  strict = false,
  beforeConfirm?: (checkout: { repoRoot: string; inManagedContext: boolean }) => Promise<void>,
): Promise<RepoContext> {
  const rootResult = await exec('git rev-parse --show-toplevel', {
    cwd,
    timeout: REPO_RESOLUTION_TIMEOUT_MS,
  });
  // bash -lc can print startup text. Only the operator path tolerates blank surrounding lines.
  const rootOutput = (rootResult.stdout ?? '').replace(/\r?\n$/, '');
  const rootPath = strict ? rootOutput : rootOutput.split(/\r?\n/).filter(line => line.trim() !== '').join('\n');
  let unresolved: RepoContext = { repoRoot: null, repoSlug: null, inManagedContext: false };
  if (rootResult.code !== 0 || rootResult.killed || !path.isAbsolute(rootPath) || /[\r\n\0]/.test(rootPath)) {
    return unresolved;
  }

  try {
    const repoRoot = fs.realpathSync.native(rootPath);
    let before: ReturnType<typeof inspectCheckout>;
    try {
      before = inspectCheckout(repoRoot, cwd, strict);
    } catch (error) {
      if (strict) throw error;
      before = null;
    }
    if (!before) {
      if (!strict) unresolved.inManagedContext = inspectManagedMarker(repoRoot, false) === true;
      return unresolved;
    }
    unresolved = { ...unresolved, inManagedContext: before.inManagedContext };

    let confirmOrigin: (() => Promise<string | null>) | undefined;
    try {
      const options = { cwd: repoRoot, timeout: REPO_RESOLUTION_TIMEOUT_MS };
      const remote = await exec(ORIGIN_PROBE, options);
      const candidate = remote.code === 0 && !remote.killed ? originCandidate(remote.stdout ?? '', repoRoot) : null;
      if (candidate) {
        // Confirm the live selector inputs as well as Git's captured selection.
        const sources = [...candidate.paths].map(([file, required]) => ({ file, required, before: originSourceSnapshot(file, required) }));
        confirmOrigin = async () => {
          const confirm = await exec(ORIGIN_PROBE, options);
          const unchanged = confirm.code === 0 && !confirm.killed && confirm.stdout === remote.stdout
            && fs.realpathSync.native(candidate.topLevel) === repoRoot && sources.every(({ file, required, before }) => {
              const after = originSourceSnapshot(file, required);
              if (!after || !before) return after === before;
              return after.dev === before.dev && after.ino === before.ino && after.size === before.size
                && after.ctimeNs === before.ctimeNs && after.mtimeNs === before.mtimeNs;
            });
          return unchanged ? candidate.slug : null;
        };
      }
    } catch {
      // Keep the checkout when only the origin lookup fails.
    }

    // A caller can load policy from the initial checkout, but no identity is
    // returned until the live checkout and origin are confirmed after that read.
    if (beforeConfirm) await beforeConfirm({ repoRoot, inManagedContext: before.inManagedContext });
    const repoSlug = confirmOrigin ? await confirmOrigin().catch(() => null) : null;
    const after = inspectCheckout(repoRoot, cwd, strict);
    if (!after || after.realCwd !== before.realCwd || after.dev !== before.dev || after.ino !== before.ino
      || after.inManagedContext !== before.inManagedContext
      || after.gitBoundary.dev !== before.gitBoundary.dev || after.gitBoundary.ino !== before.gitBoundary.ino
      // A directory's timestamps change during routine index writes; a pointer file's do not.
      || (before.gitBoundary.isFile() && (after.gitBoundary.ctimeMs !== before.gitBoundary.ctimeMs
        || after.gitBoundary.mtimeMs !== before.gitBoundary.mtimeMs))) return unresolved;
    return { repoRoot, repoSlug, inManagedContext: after.inManagedContext };
  } catch {
    return unresolved;
  }
}

async function defaultRunCommand(exec: ExtensionHarnessAdapter['exec'], args: RunCommandArgs): Promise<RunCommandResult> {
  return exec(args.command, {
    cwd: args.cwd,
    timeout: args.timeout,
  });
}

function markPendingUpdate(state: PostMergeUpdateHookState, command: string, repoContext: RepoContext): void {
  if (!repoContext.repoRoot || repoContext.repoSlug !== TARGET_REPO_SLUG) {
    return;
  }

  if (state.pendingPostMergeUpdate) {
    state.pendingRepoRoot ??= repoContext.repoRoot;
    return;
  }

  state.pendingPostMergeUpdate = true;
  state.pendingRepoRoot = repoContext.repoRoot;
}

async function resolveRepoContextSafe(
  resolveRepoContext: (cwd: string) => Promise<RepoContext>,
  cwd: string,
): Promise<RepoContext | null> {
  try {
    return await resolveRepoContext(cwd);
  } catch {
    return null;
  }
}

function markPendingPostMergeActions(state: PostMergeUpdateHookState, repoContext: RepoContext): void {
  if (!repoContext.repoRoot) {
    return;
  }
  state.pendingPostMergeActionsRoot ??= repoContext.repoRoot;
}

async function queueIfEligible(
  state: PostMergeUpdateHookState,
  resolveRepoContext: (cwd: string) => Promise<RepoContext>,
  command: string,
  cwd: string,
): Promise<boolean> {
  if (!isMergeCapableCommand(command)) {
    return false;
  }

  const repoContext = await resolveRepoContextSafe(resolveRepoContext, cwd);
  if (!repoContext?.repoRoot) {
    return false;
  }

  // postMerge.actions (#1457) runs for the repo that merged regardless of slug.
  markPendingPostMergeActions(state, repoContext);

  if (repoContext.repoSlug === TARGET_REPO_SLUG) {
    markPendingUpdate(state, command, repoContext);
  }

  // A resolved repo root means the caller should still capture the PR number (used
  // by both the dev-loops update pipeline and postMerge.actions), even for a repo
  // whose slug doesn't match TARGET_REPO_SLUG.
  return true;
}


/**
 * Best-effort main-checkout fast-forward.
 *
 * Resolves the main (primary) checkout via `git worktree list` (first entry) from
 * `pendingRoot`, then runs `syncMainCheckout`'s step-wise flow there: fetch,
 * `rev-parse --symbolic-full-name HEAD`, and `merge --ff-only origin/main` only when
 * that ref is `refs/heads/main`. `--ff-only` refuses a diverged main without
 * rewriting history, so a diverged checkout fails the merge step and the caller
 * treats it as warn-and-continue. When `git worktree list` fails, is killed, or its
 * output doesn't parse, `mainCheckout` falls back to `pendingRoot` and the sync
 * still runs there (unchanged from before the `not_on_main` diagnostic split). A
 * resolved checkout that is detached or on another branch emits the
 * `main_checkout_not_on_main` diagnostic at error level; the same outcome against
 * an UNRESOLVED (fallback) checkout stays warning-only instead, since `pendingRoot`
 * may be a linked feature worktree rather than the true main checkout. Every other
 * failure path (fetch, unreadable ref, etc.) stays warning-only regardless of
 * resolution.
 */
async function fastForwardMainCheckout(
  runCommand: (args: RunCommandArgs) => Promise<RunCommandResult>,
  pendingRoot: string,
  ctx: Pick<HarnessContext, 'hasUI' | 'ui'>,
): Promise<void> {
  let mainCheckout = pendingRoot;
  let mainCheckoutResolved = false;
  try {
    const wtResult = await runCommand({
      command: 'git worktree list',
      cwd: pendingRoot,
      timeout: MAIN_CHECKOUT_FF_FETCH_TIMEOUT_MS,
    });
    if (wtResult.code === 0 && !wtResult.killed) {
      const resolved = parseMainWorktreePath(wtResult.stdout ?? '');
      if (resolved) {
        mainCheckout = resolved;
        mainCheckoutResolved = true;
      }
    }
  } catch {
    // fall back to pendingRoot
  }

  notify(ctx, `Post-merge main-checkout fast-forward running for ${mainCheckout}`, 'info');

  const run = async (fwCommand: string): Promise<{ ok: boolean; stdout: string; reason: string }> => {
    const result = await runCommand({
      command: fwCommand,
      cwd: mainCheckout,
      timeout: MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS,
    });
    const ok = result.code === 0 && !result.killed;
    return { ok, stdout: result.stdout ?? '', reason: ok ? '' : buildFailureSummary(result) };
  };

  try {
    const syncResult = await syncMainCheckout(mainCheckout, run);
    if (syncResult.status === 'fast_forwarded') {
      notify(
        ctx,
        'Post-merge main-checkout fast-forward completed: local main advanced to origin/main',
        'info',
      );
    } else if (syncResult.status === 'not_on_main') {
      if (mainCheckoutResolved) {
        const message = syncResult.diagnostic.message;
        if (ctx.hasUI) {
          ctx.ui.notify(message, 'error');
        } else {
          process.stderr.write(message + '\n');
        }
      } else {
        // The checkout could not be resolved via `git worktree list`, so `mainCheckout`
        // is the fallback `pendingRoot` (possibly a linked feature worktree, not the
        // true main checkout). Downgrade to the generic warning instead of the
        // `main_checkout_not_on_main` diagnostic, which would be a false signal here.
        notify(
          ctx,
          `Post-merge main-checkout fast-forward skipped (warning only): ${syncResult.diagnostic.ref}`,
          'warning',
        );
      }
    } else {
      notify(
        ctx,
        `Post-merge main-checkout fast-forward skipped (warning only): ${syncResult.reason}`,
        'warning',
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    notify(ctx, `Post-merge main-checkout fast-forward skipped (warning only): ${detail}`, 'warning');
  }
}

/**
 * Best-effort post-merge worktree removal (#1627).
 *
 * Resolves the main checkout the same way fastForwardMainCheckout does, then runs
 * the shared cleanup command built by `buildWorktreeCleanupCommand` (which invokes
 * `cleanup-worktree.mjs --pr <n>` FROM the main checkout — the hook's cwd can be
 * inside the worktree being removed). Non-fatal: every failure is a warning.
 */
async function removeMergedWorktree(
  runCommand: (args: RunCommandArgs) => Promise<RunCommandResult>,
  pendingRoot: string,
  prNumber: number | null,
  ctx: Pick<HarnessContext, 'hasUI' | 'ui'>,
): Promise<void> {
  if (prNumber === null) {
    return;
  }
  let mainCheckout = pendingRoot;
  try {
    const wtResult = await runCommand({
      command: 'git worktree list',
      cwd: pendingRoot,
      timeout: MAIN_CHECKOUT_FF_FETCH_TIMEOUT_MS,
    });
    if (wtResult.code === 0 && !wtResult.killed) {
      const resolved = parseMainWorktreePath(wtResult.stdout ?? '');
      if (resolved) mainCheckout = resolved;
    }
  } catch {
    // fall back to pendingRoot
  }

  const cleanupCommand = buildWorktreeCleanupCommand(mainCheckout, prNumber);
  if (!cleanupCommand) {
    return;
  }
  notify(ctx, `Post-merge worktree cleanup running for PR #${prNumber}`, 'info');
  try {
    const result = await runCommand({
      command: cleanupCommand,
      cwd: mainCheckout,
      timeout: WORKTREE_CLEANUP_TIMEOUT_MS,
    });
    if (result.code !== 0 || result.killed) {
      notify(
        ctx,
        `Post-merge worktree cleanup skipped (warning only): ${buildFailureSummary(result)}`,
        'warning',
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    notify(ctx, `Post-merge worktree cleanup skipped (warning only): ${detail}`, 'warning');
  }
}

/**
 * Run the repo's declared `postMerge.actions` (#1457), for the repo that
 * merged — regardless of its slug (unlike the dev-loops self-update pipeline,
 * this is a consumer opt-in feature). Resolves the main checkout the same way
 * fastForwardMainCheckout/removeMergedWorktree do, then runs the shared
 * existence-guarded runner command. The runner itself stays silent (no
 * stdout) when the repo declares no postMerge.actions, so this only notifies
 * when the runner actually produced output (something ran/skipped/failed) or
 * genuinely errored — never throws out of `onAgentEnd`.
 */
async function runPostMergeActionsForRepo(
  runCommand: (args: RunCommandArgs) => Promise<RunCommandResult>,
  pendingRoot: string,
  prNumber: number | null,
  ctx: Pick<HarnessContext, 'hasUI' | 'ui'>,
): Promise<void> {
  let mainCheckout = pendingRoot;
  try {
    const wtResult = await runCommand({
      command: 'git worktree list',
      cwd: pendingRoot,
      timeout: MAIN_CHECKOUT_FF_FETCH_TIMEOUT_MS,
    });
    if (wtResult.code === 0 && !wtResult.killed) {
      const resolved = parseMainWorktreePath(wtResult.stdout ?? '');
      if (resolved) mainCheckout = resolved;
    }
  } catch {
    // fall back to pendingRoot
  }

  try {
    const result = await runCommand({
      command: buildPostMergeActionsCommand(mainCheckout, prNumber ?? undefined),
      cwd: mainCheckout,
      timeout: POST_MERGE_ACTIONS_TIMEOUT_MS,
    });
    // Only the runner's own stdout (its final JSON result line) drives notification —
    // the wrapped command is `... || true`, so a non-zero exit never surfaces here; a
    // repo with no postMerge.actions produces no stdout at all (stays silent, AC11).
    const output = trimToNull(result.stdout);
    if (output) {
      notify(ctx, `Post-merge actions: ${output}`, 'info');
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    notify(ctx, `Post-merge actions skipped (warning only): ${detail}`, 'warning');
  }
}

export function createPostMergeUpdateHook(options: CreatePostMergeUpdateHookOptions = {}) {
  const exec = options.exec ?? null;

  const resolveRepoContext = options.resolveRepoContext
    ?? (exec ? ((cwd: string) => probeRepoContext(exec, cwd)) : null);
  const runCommand = options.runCommand
    ?? (exec ? ((args: RunCommandArgs) => defaultRunCommand(exec, args)) : null);

  if (!resolveRepoContext || !runCommand) {
    throw new Error('createPostMergeUpdateHook requires an `exec` function or explicit resolveRepoContext/runCommand overrides.');
  }

  const state: PostMergeUpdateHookState = {
    pendingPostMergeUpdate: false,
    updateInFlight: false,
    pendingRepoRoot: null,
    pendingPrNumber: null,
    pendingPostMergeActionsRoot: null,
  };

  function reset(): void {
    state.pendingPostMergeUpdate = false;
    state.updateInFlight = false;
    state.pendingRepoRoot = null;
    state.pendingPrNumber = null;
    state.pendingPostMergeActionsRoot = null;
  }

  return {
    getState(): PostMergeUpdateHookState {
      return { ...state };
    },

    onSessionStart(): void {
      reset();
    },

    async onToolResult(rawEvent: unknown, ctx: Pick<HarnessContext, 'cwd'>): Promise<void> {
      // Harness events arrive as `unknown` across the neutral seam; narrow here, at the
      // single place that knows which fields this hook reads.
      const event = rawEvent as ToolResultLike;
      const command = getBashCommandFromToolResult(event);
      if (!command || event.isError) {
        return;
      }
      // `pending`: a merge-capable command whose repo root resolved (any slug) — used
      // by both the dev-loops update pipeline and postMerge.actions (#1457).
      const pending = await queueIfEligible(state, resolveRepoContext, command, ctx.cwd);
      if (pending) {
        const pr = extractPrNumberFromGhPrMergeAnywhere(command);
        if (pr !== null) state.pendingPrNumber = pr;
      }
    },

    async onUserBash(rawEvent: unknown, _ctx?: HarnessContext): Promise<UserBashResultLike | undefined> {
      const event = rawEvent as UserBashLike;
      // The seam forwards events as `unknown`; a malformed/foreign-harness event must pass
      // through untouched rather than crash the handler (downstream calls .trim() on command).
      if (!event || typeof event.command !== 'string') {
        return undefined;
      }
      const ready = isGhPrReadyCommand(event.command);
      if (!ready && !isMergeCapableCommand(event.command)) return undefined;

      const repoContext = await resolveRepoContextSafe(resolveRepoContext, event.cwd);
      if (!repoContext?.repoRoot) {
        if (!ready || !repoContext?.inManagedContext) return undefined;
        return {
          result: {
            output: 'gh pr ready blocked: could not revalidate the managed checkout. Retry from a stable checkout.',
            exitCode: 1,
            cancelled: false,
            truncated: false,
          },
        };
      }
      const managedRepoSlug = repoContext.inManagedContext ? repoContext.repoSlug : null;
      const explicitRepo = ready
        ? extractRepoFlagFromGhPrReady(event.command)
        : extractRepoFlagFromGhPrMergeAnywhere(event.command);
      if (explicitRepo && explicitRepoProvenForeign(explicitRepo, managedRepoSlug)) {
        return undefined; // provably foreign target — pass through
      }
      const inManagedRepo = deriveInManagedRepo({
        inManagedContext: repoContext.inManagedContext,
        managedRepoSlug,
        repoSlug: repoContext.repoSlug,
      });
      if (!inManagedRepo) {
        return undefined; // not a managed repo — pass through
      }

      if (ready) {
        const prNumber = extractPrNumberFromGhPrReady(event.command);
        if (prNumber === null) {
          return {
            result: {
              output: 'gh pr ready blocked: could not determine PR number from command. Include the PR number explicitly.',
              exitCode: 1,
              cancelled: false,
              truncated: false,
            },
          };
        }

        // Defense-in-depth: `repoContext.repoSlug` reaches a `bash -lc` interpolation below.
        // `normalizeGitHubRepoSlug` already guarantees it is either a clean `owner/name` or null,
        // but a non-null value that is NOT a clean slug (e.g. an injected test double, or a future
        // resolver bypassing the normalizer) must fail closed here rather than be interpolated.
        // `null` is left to the existing fail-closed path below (it renders as the literal, inert
        // string "null", not a shell metacharacter).
        if (repoContext.repoSlug && !isCleanRepoSlug(repoContext.repoSlug)) {
          return {
            result: {
              output: 'gh pr ready blocked: resolved repo identity is not a valid owner/name — refusing to run the draft-gate check.',
              exitCode: 1,
              cancelled: false,
              truncated: false,
            },
          };
        }

        // Run draft-gate evidence check
        const gateCommand = `${PRE_PR_READY_GATE_SCRIPT} --repo ${repoContext.repoSlug} --pr ${prNumber}`;
        try {
          const gateResult = await runCommand({
            command: gateCommand,
            cwd: repoContext.repoRoot,
            timeout: PR_READY_GATE_TIMEOUT_MS,
          });

          if (gateResult.code !== 0) {
            const stderr = `${gateResult.stderr ?? ''}`.trim();
            let message = `gh pr ready blocked: no visible clean draft_gate checkpoint verdict comment found for PR #${prNumber}.`;
            try {
              const parsed = JSON.parse(stderr);
              if (parsed.error) {
                message = `gh pr ready blocked: ${parsed.error}`;
              }
            } catch {
              if (stderr) {
                message = `gh pr ready blocked:\n${stderr}`;
              }
            }
            return {
              result: {
                output: message,
                exitCode: 1,
                cancelled: false,
                truncated: false,
              },
            };
          }

          // Gate passed — run the actual gh pr ready command
          const readyResult = await runCommand({
            command: event.command,
            cwd: event.cwd,
            timeout: MERGE_COMMAND_TIMEOUT_MS,
          });

          return {
            result: {
              output: buildShellOutput(readyResult),
              exitCode: readyResult.killed ? undefined : readyResult.code,
              cancelled: Boolean(readyResult.killed),
              truncated: false,
            },
          };
        } catch {
          return {
            result: {
              output: 'gh pr ready blocked: draft-gate evidence check failed (could not run guard script).',
              exitCode: 1,
              cancelled: false,
              truncated: false,
            },
          };
        }
      }

      try {
        const result = await runCommand({
          command: event.command,
          cwd: event.cwd,
          timeout: MERGE_COMMAND_TIMEOUT_MS,
        });

        if (result.code === 0 && !result.killed) {
          markPendingUpdate(state, event.command, repoContext);
          markPendingPostMergeActions(state, repoContext);
          const pr = extractPrNumberFromGhPrMergeAnywhere(event.command);
          if (pr !== null) state.pendingPrNumber = pr;
        }

        return {
          result: {
            output: buildShellOutput(result),
            exitCode: result.killed ? undefined : result.code,
            cancelled: Boolean(result.killed),
            truncated: false,
          },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          result: {
            output: detail,
            exitCode: 1,
            cancelled: false,
            truncated: false,
          },
        };
      }
    },

    async onAgentEnd(_event: unknown, ctx: Pick<HarnessContext, 'cwd' | 'hasUI' | 'ui'>): Promise<void> {
      const shouldRunUpdate = state.pendingPostMergeUpdate;
      const actionsRoot = state.pendingPostMergeActionsRoot;
      if ((!shouldRunUpdate && !actionsRoot) || state.updateInFlight) {
        return;
      }

      // Capture before reset() clears it — the main-checkout fast-forward runs after the
      // pi-update step and needs a repo root to resolve the main checkout from.
      const pendingRoot = state.pendingRepoRoot ?? ctx.cwd;

      state.updateInFlight = true;

      if (shouldRunUpdate) {
        notify(ctx, `Post-merge update running: ${POST_MERGE_UPDATE_COMMAND}`, 'info');

        try {
          const result = await runCommand({
            command: POST_MERGE_UPDATE_COMMAND,
            cwd: pendingRoot,
            timeout: POST_MERGE_UPDATE_TIMEOUT_MS,
          });

          if (result.code === 0 && !result.killed) {
            notify(ctx, `Post-merge update completed: ${POST_MERGE_UPDATE_COMMAND}`, 'info');
          } else {
            notify(
              ctx,
              `Post-merge update failed (warning only): ${buildFailureSummary(result)}`,
              'warning',
            );
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          notify(ctx, `Post-merge update failed (warning only): ${detail}`, 'warning');
        }
      }

      try {
        if (shouldRunUpdate) {
          // Best-effort main-checkout fast-forward (#1596): the dev-loop merges remotely
          // but never fast-forwarded the main checkout's local main, so read-only gate
          // scripts ran stale code. Never throw out of onAgentEnd; reset() must still run.
          await fastForwardMainCheckout(runCommand, pendingRoot, ctx).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error);
            notify(ctx, `Post-merge main-checkout fast-forward skipped (warning only): ${detail}`, 'warning');
          });
          // Post-merge worktree removal (#1627): remove the merged branch's worktree from
          // the main checkout, non-fatal (never throws out of onAgentEnd).
          await removeMergedWorktree(runCommand, pendingRoot, state.pendingPrNumber, ctx).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error);
            notify(ctx, `Post-merge worktree cleanup skipped (warning only): ${detail}`, 'warning');
          });
        }
        if (actionsRoot) {
          // postMerge.actions (#1457): runs for the repo that merged regardless of
          // slug, independently of the dev-loops-only update/FF/cleanup pipeline above.
          await runPostMergeActionsForRepo(runCommand, actionsRoot, state.pendingPrNumber, ctx).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error);
            notify(ctx, `Post-merge actions skipped (warning only): ${detail}`, 'warning');
          });
        }
      } finally {
        reset();
      }
    },
  };
}
