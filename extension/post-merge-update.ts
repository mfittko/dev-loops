import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from '@dev-loops/core/cli/primitives';
import type { ExtensionHarnessAdapter, HarnessContext, HarnessExecResult } from '@dev-loops/core/harness/extension-adapter';
import {
  TARGET_REPO_SLUG,
  trimToNull,
  normalizeGitHubRepoSlug,
  isCleanRepoSlug,
  isMergeCapableCommand,
  isGhPrReadyCommand,
  extractPrNumberFromGhPrReady,
  extractRepoFlagFromGhPrReady,
  extractRepoFlagFromGhPrMergeAnywhere,
  extractPrNumberFromGhPrMergeAnywhere,
  commandContainsGhPrMerge,
  DEVLOOPS_CONFIG_VARIANTS,
} from '@dev-loops/core/loop/bash-command-classify';
import { keepSameRepoClosingRefs } from '@dev-loops/core/github/issue-ops';
import { viewPr } from '@dev-loops/core/github/pr-reads';
import { parseMainWorktreePath } from '@dev-loops/core/loop/worktree-guard';
import { runPostMergeSteps, type PostMergeSteps } from '../scripts/github/_merge-post-steps.mts';
import { cleanupWorktree } from '../scripts/loop/cleanup-worktree.mts';
import { commandTextHoldsGhPrMerge, mayMergeHere, passesThrough, plainMergeTargetsRepo, readActionsResult, readPlainMerge, readyGateRefusal, readyTargetRefusal, unfinishedSteps, unqueuedMergeWarning } from './tool-call-policy.ts';
import {
  buildWorktreeCleanupCommand,
  buildPostMergeActionsCommand,
  WORKTREE_CLEANUP_TIMEOUT_MS,
  MAIN_CHECKOUT_FF_FETCH_TIMEOUT_MS,
  MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS,
  POST_MERGE_ACTIONS_TIMEOUT_MS,
  syncMainCheckout,
} from '@dev-loops/core/loop/main-checkout-ff';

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
export const PRE_PR_READY_GATE_SCRIPT = `node ${shellQuote(fileURLToPath(new URL('../scripts/loop/pre-pr-ready-gate.mts', import.meta.url)))}`;

const POST_MERGE_ACTIONS_SCRIPT = fileURLToPath(new URL('../scripts/loop/run-post-merge-actions.mts', import.meta.url));

const MERGE_COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const POST_MERGE_UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
const REPO_RESOLUTION_TIMEOUT_MS = 5_000;
const PR_READY_GATE_TIMEOUT_MS = 30_000;

type RepoContext = {
  repoRoot: string | null;
  repoSlug: string | null;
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
  /** Test seam: replaces later steps of a typed merge. */
  postMergeSteps?: Partial<PostMergeSteps>;
};

// One merge the operator typed. `done` holds the later steps that finished, for a second run in this session.
type TypedMerge = { repo: string; pr: number; repoRoot: string; queued: boolean; done: Set<keyof PostMergeSteps> };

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

async function defaultResolveRepoContext(exec: ExtensionHarnessAdapter['exec'], cwd: string): Promise<RepoContext> {
  const rootResult = await exec('git rev-parse --show-toplevel', {
    cwd,
    timeout: REPO_RESOLUTION_TIMEOUT_MS,
  });
  if (rootResult.code !== 0) {
    return { repoRoot: null, repoSlug: null, inManagedContext: false };
  }

  const repoRoot = trimToNull(rootResult.stdout);
  if (!repoRoot) {
    return { repoRoot: null, repoSlug: null, inManagedContext: false };
  }

  const inManagedContext = DEVLOOPS_CONFIG_VARIANTS.some((ext) => fs.existsSync(path.join(repoRoot, `.devloops${ext}`)));

  // `repoRoot`/`inManagedContext` are known-good here. An unreadable remote gives repoSlug null
  // (`readRemoteConfig` never throws), so the guards still apply: fail closed.
  const remotes = await readRemoteConfig((args) => defaultRunCommand(exec, args), repoRoot);
  // The last value counts, as `git config --get` reads it.
  const originUrl = [...(remotes ?? '').matchAll(/^remote\.origin\.url (.*)$/gm)].at(-1)?.[1];

  return {
    repoRoot,
    repoSlug: originUrl === undefined ? null : normalizeGitHubRepoSlug(originUrl),
    inManagedContext,
  };
}

async function defaultRunCommand(exec: ExtensionHarnessAdapter['exec'], args: RunCommandArgs): Promise<RunCommandResult> {
  return exec(args.command, {
    cwd: args.cwd,
    timeout: args.timeout,
  });
}

// The remotes of the checkout (origin URL and `gh` markers); `null` when they cannot be read.
async function readRemoteConfig(
  runCommand: (args: RunCommandArgs) => Promise<RunCommandResult>,
  repoRoot: string,
): Promise<string | null> {
  try {
    const result = await runCommand({
      command: "git config --get-regexp '^remote\\..*\\.(url|gh-resolved)$'",
      cwd: repoRoot,
      timeout: REPO_RESOLUTION_TIMEOUT_MS,
    });
    return result.code === 0 && !result.killed ? result.stdout ?? '' : null;
  } catch {
    return null;
  }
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

/** The slug reaches a printed command, so only a clean `owner/name` counts. */
function printableSlug(repoSlug: string | null): string | null {
  return repoSlug && isCleanRepoSlug(repoSlug) ? repoSlug : null;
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


// The main (primary) checkout is the first entry of `git worktree list`; `fallback` answers when that cannot be read.
async function resolveMainCheckout(
  runCommand: (args: RunCommandArgs) => Promise<RunCommandResult>,
  fallback: string,
): Promise<{ path: string; resolved: boolean }> {
  try {
    const wtResult = await runCommand({
      command: 'git worktree list',
      cwd: fallback,
      timeout: MAIN_CHECKOUT_FF_FETCH_TIMEOUT_MS,
    });
    if (wtResult.code === 0 && !wtResult.killed) {
      const resolved = parseMainWorktreePath(wtResult.stdout ?? '');
      if (resolved) return { path: resolved, resolved: true };
    }
  } catch {
    // fall back
  }
  return { path: fallback, resolved: false };
}

function notifyNotOnMain(ctx: Pick<HarnessContext, 'hasUI' | 'ui'>, message: string): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, 'error');
  } else {
    process.stderr.write(message + '\n');
  }
}

/**
 * The later steps of a merge the operator typed: the steps of the merge command
 * (`_merge-post-steps`). A second typed merge of the same PR repeats only the
 * steps that did not finish. Returns the steps that ran in this call.
 */
async function runTypedMergeSteps(
  runCommand: (args: RunCommandArgs) => Promise<RunCommandResult>,
  merge: TypedMerge,
  overrides: Partial<PostMergeSteps>,
  ctx: Pick<HarnessContext, 'cwd' | 'hasUI' | 'ui'>,
): Promise<Set<string>> {
  const rerun = `Run \`gh pr merge ${merge.pr} --repo ${merge.repo}\` again to run the missing steps.`;
  let ran = new Set<string>();
  // The default step starts `process.execPath`, which is Pi itself in a compiled Bun binary.
  const actions: PostMergeSteps['actions'] = async ({ mainCheckout, pr }) => readActionsResult(await runCommand({
    command: `node ${shellQuote(POST_MERGE_ACTIONS_SCRIPT)} --repo-root ${shellQuote(mainCheckout)} --pr ${pr}`,
    cwd: mainCheckout,
    timeout: POST_MERGE_ACTIONS_TIMEOUT_MS,
  }));
  try {
    const main = await resolveMainCheckout(runCommand, merge.repoRoot);
    const view = (await viewPr(
      { repo: merge.repo, pr: merge.pr, fields: 'state,headRefName,headRefOid,closingIssuesReferences' },
      { env: process.env },
    )).pr;
    // `gh pr merge --auto` exits 0 before the merge.
    if (view?.state !== 'MERGED') {
      notify(ctx, `Post-merge steps of PR #${merge.pr} not run: the PR is not merged. After the merge: ${rerun}`, 'warning');
      return ran;
    }
    const closingIssues: number[] = (keepSameRepoClosingRefs(view, merge.repo)?.closingIssuesReferences ?? [])
      .map((ref: { number?: unknown }) => ref?.number)
      .filter(Number.isInteger);
    const skipDone = Object.fromEntries([...merge.done].map((name) => [name, () => ({ ok: true, status: 'fast_forwarded' })]));
    notify(ctx, `Post-merge steps running for PR #${merge.pr}`, 'info');
    const done = new Set<string>(merge.done);
    const results = await runPostMergeSteps({
      mainCheckout: main.path,
      cwd: ctx.cwd,
      repo: merge.repo,
      pr: merge.pr,
      branch: trimToNull(view.headRefName),
      headSha: view.headRefOid,
      closingIssues,
      env: process.env,
      cleanupWorktree,
    }, { actions, ...overrides, ...skipDone });
    ran = new Set(Object.keys(results).filter((name) => !done.has(name)));
    const unfinished = unfinishedSteps(results);
    for (const name of Object.keys(results) as (keyof PostMergeSteps)[]) {
      if (!unfinished.some((step) => step.name === name)) merge.done.add(name);
    }
    const fastForward = results.fastForward as { status?: string; diagnostic?: { message: string } } | undefined;
    // An unresolved checkout may be a linked worktree, so only a resolved one gets the not-on-main diagnostic.
    if (main.resolved && fastForward?.status === 'not_on_main' && fastForward.diagnostic) {
      notifyNotOnMain(ctx, fastForward.diagnostic.message);
    }
    // A step can finish and still leave work to the operator (a deferral follow-up without a release issue).
    const manual = (results.deferralFollowUp as { ok?: boolean; recovery?: string | null } | undefined);
    if (manual?.ok !== false && manual?.recovery) {
      notify(ctx, `Post-merge deferred findings of PR #${merge.pr} need a manual step: ${manual.recovery}`, 'warning');
    }
    if (unfinished.length === 0) {
      notify(ctx, `Post-merge steps completed for PR #${merge.pr}`, 'info');
      return ran;
    }
    const detail = unfinished.map((step) => `${step.name}: ${step.reason}${step.recovery ? ` (${step.recovery})` : ''}`).join('; ');
    notify(ctx, `Post-merge steps of PR #${merge.pr} did not finish (warning only): ${detail}. ${rerun}`, 'warning');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    notify(ctx, `Post-merge steps of PR #${merge.pr} skipped (warning only): ${detail}. ${rerun}`, 'warning');
  }
  return ran;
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
  const { path: mainCheckout, resolved: mainCheckoutResolved } = await resolveMainCheckout(runCommand, pendingRoot);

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
        notifyNotOnMain(ctx, syncResult.diagnostic.message);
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
  const { path: mainCheckout } = await resolveMainCheckout(runCommand, pendingRoot);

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
  const { path: mainCheckout } = await resolveMainCheckout(runCommand, pendingRoot);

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
    ?? (exec ? ((cwd: string) => defaultResolveRepoContext(exec, cwd)) : null);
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
  // Kept across agent turns, so a second run knows which steps finished.
  const typedMerges = new Map<string, TypedMerge>();
  // True when a merge other than a queued typed merge asked for the older steps in this turn.
  let otherMergeAsked = false;
  // The PR number for the older `postMerge.actions`. `state.pendingPrNumber` feeds the older cleanup.
  let actionsPrNumber: number | null = null;

  function queueTypedMerge(repo: string, pr: number, repoRoot: string): void {
    const key = `${repo}#${pr}`;
    const merge = typedMerges.get(key) ?? { repo, pr, repoRoot, queued: false, done: new Set<keyof PostMergeSteps>() };
    merge.repoRoot = repoRoot;
    merge.queued = true;
    typedMerges.set(key, merge);
  }

  function reset(): void {
    state.pendingPostMergeUpdate = false;
    state.updateInFlight = false;
    state.pendingRepoRoot = null;
    state.pendingPrNumber = null;
    state.pendingPostMergeActionsRoot = null;
    otherMergeAsked = false;
    actionsPrNumber = null;
  }

  return {
    getState(): PostMergeUpdateHookState {
      return { ...state };
    },

    onSessionStart(): void {
      reset();
      typedMerges.clear();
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
        otherMergeAsked = true;
        const pr = extractPrNumberFromGhPrMergeAnywhere(command);
        if (pr !== null) {
          state.pendingPrNumber = pr;
          actionsPrNumber = pr;
        }
      }
    },

    async onUserBash(rawEvent: unknown, ctx?: HarnessContext): Promise<UserBashResultLike | undefined> {
      const event = rawEvent as UserBashLike;
      // The seam forwards events as `unknown`; a malformed/foreign-harness event must pass
      // through untouched rather than crash the handler (downstream calls .trim() on command).
      if (!event || typeof event.command !== 'string') {
        return undefined;
      }
      // Intercept gh pr ready before any other checks
      if (isGhPrReadyCommand(event.command)) {
        const repoContext = await resolveRepoContextSafe(resolveRepoContext, event.cwd);
        if (!repoContext?.repoRoot) {
          return undefined;
        }
        // The same command may merge too; a ready command that runs gets the merge warning then.
        const warnMerge = () => {
          if (ctx && mayMergeHere(event.command, repoContext)) notify(ctx, unqueuedMergeWarning(printableSlug(repoContext.repoSlug)), 'warning');
        };
        if (passesThrough(extractRepoFlagFromGhPrReady(event.command), repoContext)) {
          warnMerge();
          return undefined;
        }

        const prNumber = extractPrNumberFromGhPrReady(event.command);
        const refusal = readyTargetRefusal(prNumber);
        if (refusal !== null) {
          return { result: { output: refusal, exitCode: 1, cancelled: false, truncated: false } };
        }

        // The repo slug reaches a `bash -lc` interpolation: fail closed unless it is a clean `owner/name`.
        // A null slug renders as the inert word "null".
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
            return {
              result: {
                output: readyGateRefusal(gateResult.stderr, prNumber),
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
          warnMerge();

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

      // The text test sees a merge in a subshell or behind `sudo`, the second reader one behind `env` or an
      // assignment: Pi runs those itself, after the warning.
      const runs = isMergeCapableCommand(event.command);
      const mentionsMerge = commandTextHoldsGhPrMerge(event.command) || commandContainsGhPrMerge(event.command);
      if (!runs && !mentionsMerge) {
        return undefined;
      }

      const repoContext = await resolveRepoContextSafe(resolveRepoContext, event.cwd);
      if (!repoContext?.repoRoot) {
        return undefined;
      }
      const slug = printableSlug(repoContext.repoSlug);
      if (passesThrough(extractRepoFlagFromGhPrMergeAnywhere(event.command), repoContext)) {
        // The first merge names another repository; a further one may still merge here.
        if (ctx && mayMergeHere(event.command, repoContext)) notify(ctx, unqueuedMergeWarning(slug), 'warning');
        return undefined;
      }
      if (!runs) {
        if (ctx) notify(ctx, unqueuedMergeWarning(slug), 'warning');
        return undefined;
      }

      try {
        const result = await runCommand({
          command: event.command,
          cwd: event.cwd,
          timeout: MERGE_COMMAND_TIMEOUT_MS,
        });

        const plain = readPlainMerge(event.command);
        if (result.code === 0 && !result.killed) {
          markPendingUpdate(state, event.command, repoContext);
          const remotes = slug && plain && plain.repo === null ? await readRemoteConfig(runCommand, repoContext.repoRoot) : null;
          if (slug && plain && plainMergeTargetsRepo(plain, slug, process.env.GH_REPO, remotes)) {
            queueTypedMerge(slug, plain.pr, repoContext.repoRoot);
          } else {
            // A `git merge`, or a merge whose PR or target repository is not certain.
            otherMergeAsked = true;
            markPendingPostMergeActions(state, repoContext);
            actionsPrNumber = extractPrNumberFromGhPrMergeAnywhere(event.command) ?? actionsPrNumber;
            // The number may name a PR of another repository, so the older cleanup never gets it.
            if (ctx && mentionsMerge) notify(ctx, unqueuedMergeWarning(slug), 'warning');
          }
        } else if (ctx && mentionsMerge) {
          // A failed or killed command can have merged first (`--delete-branch` fails after the merge).
          notify(ctx, unqueuedMergeWarning(slug), 'warning');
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
      const typed = [...typedMerges.values()].filter((merge) => merge.queued);
      if ((!shouldRunUpdate && !actionsRoot && typed.length === 0) || state.updateInFlight) {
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
        // The repositories where a shared step ran in this call, per step.
        const covered = new Set<string>();
        for (const merge of typed) {
          merge.queued = false;
          const ran = await runTypedMergeSteps(runCommand, merge, options.postMergeSteps ?? {}, ctx);
          for (const name of ran) covered.add(`${name}:${merge.repoRoot}`);
        }
        if (shouldRunUpdate) {
          // Best-effort main-checkout fast-forward (#1596): the dev-loop merges remotely
          // but never fast-forwarded the main checkout's local main, so read-only gate
          // scripts ran stale code. Never throw out of onAgentEnd; reset() must still run.
          // A second run of a typed merge repeats no fast-forward that already finished.
          const own = typed.filter((merge) => merge.repoRoot === pendingRoot);
          const finished = !otherMergeAsked && own.length > 0 && own.every((merge) => merge.done.has('fastForward'));
          if (!covered.has(`fastForward:${pendingRoot}`) && !finished) {
            await fastForwardMainCheckout(runCommand, pendingRoot, ctx).catch((error) => {
              const detail = error instanceof Error ? error.message : String(error);
              notify(ctx, `Post-merge main-checkout fast-forward skipped (warning only): ${detail}`, 'warning');
            });
          }
          // Post-merge worktree removal (#1627): remove the merged branch's worktree from
          // the main checkout, non-fatal (never throws out of onAgentEnd). The pending PR
          // number is never that of a queued typed merge, so no shared step covers it.
          await removeMergedWorktree(runCommand, pendingRoot, state.pendingPrNumber, ctx).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error);
            notify(ctx, `Post-merge worktree cleanup skipped (warning only): ${detail}`, 'warning');
          });
        }
        if (actionsRoot && !covered.has(`actions:${actionsRoot}`)) {
          // postMerge.actions (#1457): runs for the repo that merged regardless of
          // slug, independently of the dev-loops-only update/FF/cleanup pipeline above.
          await runPostMergeActionsForRepo(runCommand, actionsRoot, actionsPrNumber, ctx).catch((error) => {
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
