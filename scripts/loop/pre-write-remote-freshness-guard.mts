#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, runChild, shellQuote } from "../_cli-primitives.mts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isBranchName, normalizeBaseBranch } from "../lib/anchor-base-ref.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, ONE_DASH_OUTPUT_OPTIONS, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage: pre-write-remote-freshness-guard.mjs (--branch <name> | --base <name>)\nRefresh remote branch state before starting local file writes (--branch), or check that HEAD contains the current origin/<base> (--base; exits nonzero with base_stale_integrate_first when stale, base_fetch_failed when the fetch fails or times out, or base_not_origin_branch for a SHA, revision expression or non-origin remote ref). --branch exits nonzero with remote_ahead, or with remote_branch_missing and a recovery when origin has no such branch.\n\n${JQ_OUTPUT_USAGE}`;
const execFileAsync = (command: string, args: string[], options: Parameters<typeof execFile>[2]) => promisify(execFile)(command, args, options);
const SANDBOX_FETCH_RECOVERY = 'operator: in the Codex config, set sandbox_workspace_write.writable_roots to ["<repo>/.git","<repo>/.git/worktrees/<name>"], then start a new Codex session and rerun this command. The second path is needed once per worktree, and only when the session starts in that worktree. With this setting, a sandboxed Codex session can also change the Git hooks and the Git configuration of the repository.';
// A linked worktree's metadata sits under .git, which the Codex workspace-write sandbox protects. Match English Git output (LC_ALL=C).
export const sandboxFetchRecovery = (stderr: string) => (/\/\.git\/worktrees\/[^/\n]+\/FETCH_HEAD'?: Operation not permitted/u.test(stderr) ? SANDBOX_FETCH_RECOVERY : undefined);
const parseError = (message: string) => buildParseError(USAGE)(message);
const lines = (s: string) => s.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
async function runGit(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined) {
  const result = await runChild(command, args, env, undefined, { cwd });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `${command} exited with code ${result.code}`);
  return result.stdout;
}

interface FetchError {
  stderr?: string;
  message?: string;
  killed?: boolean;
}

/** The verdict of checkBaseFreshness; `error` names the refusal. */
export interface Freshness {
  ok: boolean;
  error?: string;
  status?: string;
  base: string;
  message?: string;
  recovery?: string;
  newerCommits?: string[];
  foreignFiles?: string[];
  remedy?: string;
}

/**
 * Stale-base preflight (issue 2885): fetch origin/<base> with an explicit refspec and report
 * commits on it that HEAD lacks. `foreignFiles` are files whose content differs from origin/<base>
 * (two-dot) but that the branch never touched (three-dot), the stale-base signature.
 */
export async function checkBaseFreshness({ base: rawBase, head: rawHead = "HEAD", cwd = process.cwd(), env = process.env, gitCommand = "git", fetchTimeoutMs = 60_000, trusted = false, fetch = true }: {
  base: string; head?: string; cwd?: string; env?: NodeJS.ProcessEnv; gitCommand?: string; fetchTimeoutMs?: number; trusted?: boolean; fetch?: boolean;
}): Promise<Freshness> {
  // Scrub the git-dir overrides so every spawn targets cwd, never an inherited repository.
  const gitEnv = { ...gitEnvNoDirOverrides(env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C" };
  const git = async (args: string[]) => lines(await runGit(gitCommand, args, gitEnv, cwd));
  // `trusted`: the caller passes GitHub's baseRefName, which is always an origin branch, so skip the user-input remote-name probe.
  const base = trusted ? rawBase : normalizeBaseBranch(rawBase);
  const notBranch = (message: string) => ({ ok: false, error: "base_not_origin_branch", base: rawBase, message });
  if (!isBranchName(base, { allowSlash: true })) return notBranch(`${rawBase} is not an origin branch name`);
  // A trusted baseRefName is already a branch (even `origin/release` or 40 hex characters): only untrusted input needs the ambiguity checks.
  if (!trusted && (base.startsWith("refs/") || base.startsWith("origin/"))) return notBranch(`${rawBase} is not an origin branch name`);
  // A full-length SHA is never an untrusted origin branch: classify it before any network call.
  if (!trusted && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(base)) return notBranch(`${rawBase} is a SHA, not an origin branch`);
  if (!trusted && base.includes("/")) {
    const remote = base.split("/")[0];
    if (remote !== "origin" && (await git(["remote"]).catch((): string[] => [])).includes(remote)) return notBranch(`${rawBase} names the remote ${remote}, not an origin branch`);
  }
  try {
    // Sibling worktrees share one ref store: retry a bounded number of times on a ref-lock collision.
    // `fetch: false` (a read-only caller) judges against the existing origin ref.
    for (let attempt = 1; fetch; attempt += 1) {
      try {
        await execFileAsync(gitCommand, ["fetch", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { cwd, env: gitEnv, timeout: fetchTimeoutMs });
        break;
      } catch (error) {
        if (attempt >= 3 || !/cannot lock ref|Unable to create '.*\.lock'/u.test((error as FetchError)?.stderr ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  } catch (caught) {
    const error = caught as FetchError;
    // A hex-only value with no such origin branch is an abbreviated SHA, not a stale-base failure.
    if (/^[0-9a-f]+$/iu.test(base) && /couldn't find remote ref/u.test(error?.stderr ?? "")) return notBranch(`${rawBase} is not an origin branch (looks like a SHA)`);
    const message = error?.killed ? `git fetch timed out after ${fetchTimeoutMs}ms` : (error?.stderr?.trim() || error?.message || String(error));
    const recovery = sandboxFetchRecovery(message);
    return { ok: false, error: "base_fetch_failed", base, message, ...(recovery && { recovery }) };
  }
  // The verdict describes the reviewed head, not the checkout: fail closed when it does not resolve locally.
  let head = "HEAD";
  if (rawHead !== "HEAD") {
    const unresolved = { ok: false, error: "base_head_unresolved", base, message: `head ${rawHead} does not resolve to a local commit` };
    if (!/^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/iu.test(rawHead)) return unresolved;
    head = (await git(["rev-parse", "--verify", "--quiet", `${rawHead}^{commit}`]).catch(() => []))[0];
    if (!head) return unresolved;
  }
  // Fully qualified: a bare `origin/<base>` can resolve to a same-named tag or branch before the fetched remote-tracking ref.
  const remoteRef = `refs/remotes/origin/${base}`;
  const newerCommits = await git(["log", `${head}..${remoteRef}`, "--no-decorate", "--no-show-signature", "--format=%h %s"]);
  if (newerCommits.length === 0) return { ok: true, status: "base_current", base };
  // `-z` gives each name as it is, without the C quoting of the line output.
  const names = async (range: string) => (await runGit(gitCommand, ["diff", "--name-only", "-z", range], gitEnv, cwd)).split("\0").filter(Boolean);
  const touched = new Set(await names(`${remoteRef}...${head}`));
  const foreignFiles = (await names(`${remoteRef}..${head}`)).filter((f) => !touched.has(f));
  return {
    ok: false,
    error: "base_stale_integrate_first",
    base,
    newerCommits,
    foreignFiles,
    // The text names the actor: a gate coordinator that pushed the merge would move the head of its own round.
    // No path from cwd: it can be another checkout than the PR worktree, and the command pushes.
    recovery: `the dev-loop coordinator runs \`dev-loops-run --repo-root <worktree> scripts/loop/resolve-pr-conflicts.mjs --base ${shellQuote(base)} --push\` in the PR worktree, then re-runs \`loop gate-coordination\` and follows its next action; a gate coordinator hands this refusal back`,
    remedy: `Merge origin/${base} into the branch via scripts/loop/resolve-pr-conflicts.mjs. Never rebase a pushed branch. Never force-push. Push the merge, re-derive spec identity, and re-validate at the new head.`,
  };
}

/**
 * Validation and verdict seams (issue 2885 slice 2b): the refusal reason when `head` lacks commits on
 * origin/<base>, else null. Without `base` it checks the default branch origin/HEAD names. Only
 * base_stale_integrate_first refuses; a fetch failure, an unresolved head or no origin/HEAD proceeds.
 */
export async function staleBaseReason({ base, head, cwd, env = process.env, check = checkBaseFreshness }: { base?: string | null; head: string; cwd: string; env?: NodeJS.ProcessEnv; check?: typeof checkBaseFreshness }) {
  if (!base) {
    const gitEnv = gitEnvNoDirOverrides(env);
    // No --short: it returns remotes/origin/<b> when a local branch named origin/<b> exists.
    const prefix = "refs/remotes/origin/";
    base = await runGit("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], gitEnv, cwd)
      .then((stdout) => (stdout.trim().startsWith(prefix) ? stdout.trim().slice(prefix.length) : ""), () => "");
    if (!base) return null;
  }
  const freshness = await check({ base, head, cwd, env, trusted: true });
  if (freshness?.error !== "base_stale_integrate_first") return null;
  // cast: this refusal always names the newer commits.
  const newer = freshness.newerCommits as string[];
  const more = newer.length > 5 ? ` (+${newer.length - 5} more)` : "";
  return `base_stale_integrate_first: head ${head} does not contain origin/${base}; newer commits: ${newer.slice(0, 5).join("; ")}${more}. ${freshness.remedy}`;
}

interface Options extends OutputOptions {
  branch?: string;
  base?: string;
}

interface Seams {
  cwd?: string;
  gitCommand?: string;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, ...ONE_DASH_OUTPUT_OPTIONS, branch: { type: "string" }, base: { type: "string" } };

export function parseRemoteFreshnessGuardCliArgs(argv: readonly string[]): Options {
  const options: Options = { help: false, branch: undefined, base: undefined, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (options.help) return options;
  if (options.branch !== undefined && options.base !== undefined) throw parseError("--branch and --base are mutually exclusive");
  if (options.branch === undefined && options.base === undefined) throw parseError("--branch <name> or --base <name> is required");
  return options;
}

async function operate(options: Options, { env, cwd = process.cwd(), gitCommand = "git" }: CommandContext & Seams) {
  if (options.base !== undefined) return checkBaseFreshness({ base: options.base, cwd, env, gitCommand });
  // cast: the parser requires one of --branch and --base.
  const branch = options.branch as string;
  const gitEnv = gitEnvNoDirOverrides(env);
  try {
    await runGit(gitCommand, ["fetch", "origin", branch], { ...gitEnv, LC_ALL: "C", LANGUAGE: "C" }, cwd);
  } catch (error) {
    const { message } = error as Error;
    if (!/couldn't find remote ref/u.test(message)) throw Object.assign(error as Error, { recovery: sandboxFetchRecovery(message) });
    const recovery = `When this branch has no PR and \`git rev-parse --verify --quiet refs/remotes/origin/${shellQuote(branch)}\` prints nothing, the branch was never pushed: skip only this check and continue with the next step of your route. Otherwise write and push nothing and hand back this refusal; operator: restore the branch on origin or close its PR.`;
    return { ok: false, error: "remote_branch_missing", branch, recovery };
  }
  const logOutput = await runGit(gitCommand, ["log", `HEAD..origin/${branch}`, "--oneline"], gitEnv, cwd);
  const newCommits = logOutput.split(/\r?\n/u).map(l => l.trim()).filter(l => l.length > 0);
  return newCommits.length === 0 ? { ok: true, status: "up_to_date" } : { ok: false, error: "remote_ahead", newCommits };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseRemoteFreshnessGuardCliArgs,
  operate,
  outputToStderr: (result) => !result.ok,
  // A failed --base check never exits 0, also under --silent with a truthy filter.
  exitCode: (result, { base }, code) => (base !== undefined && !result.ok ? code || 1 : code),
  formatError: (error) => formatCliError(error),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
