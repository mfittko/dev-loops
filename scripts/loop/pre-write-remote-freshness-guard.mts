#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue, runChild, shellQuote } from "../_cli-primitives.mts";
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { isBranchName, normalizeBaseBranch } from "../lib/anchor-base-ref.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";

const USAGE = `Usage: pre-write-remote-freshness-guard.mjs (--branch <name> | --base <name>)\nRefresh remote branch state before starting local file writes (--branch), or check that HEAD contains the current origin/<base> (--base; exits nonzero with base_stale_integrate_first when stale, base_fetch_failed when the fetch fails or times out, or base_not_origin_branch for a SHA, revision expression or non-origin remote ref). --branch exits nonzero with remote_ahead, or with remote_branch_missing and a recovery when origin has no such branch.\n\n${JQ_OUTPUT_USAGE}`;
const execFileAsync = promisify(execFile);
const SANDBOX_FETCH_RECOVERY = 'operator: in the Codex config, set sandbox_workspace_write.writable_roots to ["<repo>/.git","<repo>/.git/worktrees/<name>"], then start a new Codex session and rerun this command. The second path is needed once per worktree, and only when the session starts in that worktree. With this setting, a sandboxed Codex session can also change the Git hooks and the Git configuration of the repository.';
// A linked worktree's metadata sits under .git, which the Codex workspace-write sandbox protects. Match English Git output (LC_ALL=C).
export const sandboxFetchRecovery = (stderr: string) => (/\/\.git\/worktrees\/[^/\n]+\/FETCH_HEAD'?: Operation not permitted/u.test(stderr) ? SANDBOX_FETCH_RECOVERY : undefined);
const parseError = buildParseError(USAGE);
const lines = (s) => s.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
async function runGit(command, args, env, cwd) {
  const result = await runChild(command, args, env, undefined, { cwd });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `${command} exited with code ${result.code}`);
  return result.stdout;
}

/**
 * Stale-base preflight (issue 2885): fetch origin/<base> with an explicit refspec and report
 * commits on it that HEAD lacks. `foreignFiles` are files whose content differs from origin/<base>
 * (two-dot) but that the branch never touched (three-dot), the stale-base signature.
 */
export async function checkBaseFreshness({ base: rawBase, head: rawHead = "HEAD", cwd = process.cwd(), env = process.env, gitCommand = "git", fetchTimeoutMs = 60_000, trusted = false, fetch = true }) {
  // Scrub the git-dir overrides so every spawn targets cwd, never an inherited repository.
  const gitEnv = { ...gitEnvNoDirOverrides(env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C" };
  const git = async (args) => lines(await runGit(gitCommand, args, gitEnv, cwd));
  // `trusted`: the caller passes GitHub's baseRefName, which is always an origin branch, so skip the user-input remote-name probe.
  const base = trusted ? rawBase : normalizeBaseBranch(rawBase);
  const notBranch = (message) => ({ ok: false, error: "base_not_origin_branch", base: rawBase, message });
  if (!isBranchName(base, { allowSlash: true })) return notBranch(`${rawBase} is not an origin branch name`);
  // A trusted baseRefName is already a branch (even `origin/release` or 40 hex characters): only untrusted input needs the ambiguity checks.
  if (!trusted && (base.startsWith("refs/") || base.startsWith("origin/"))) return notBranch(`${rawBase} is not an origin branch name`);
  // A full-length SHA is never an untrusted origin branch: classify it before any network call.
  if (!trusted && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(base)) return notBranch(`${rawBase} is a SHA, not an origin branch`);
  if (!trusted && base.includes("/")) {
    const remote = base.split("/")[0];
    if (remote !== "origin" && (await git(["remote"]).catch(() => [])).includes(remote)) return notBranch(`${rawBase} names the remote ${remote}, not an origin branch`);
  }
  try {
    // Sibling worktrees share one ref store: retry a bounded number of times on a ref-lock collision.
    // `fetch: false` (a read-only caller) judges against the existing origin ref.
    for (let attempt = 1; fetch; attempt += 1) {
      try {
        await execFileAsync(gitCommand, ["fetch", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { cwd, env: gitEnv, timeout: fetchTimeoutMs });
        break;
      } catch (error) {
        if (attempt >= 3 || !/cannot lock ref|Unable to create '.*\.lock'/u.test(error?.stderr ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  } catch (error) {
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
  const touched = new Set(await git(["diff", "--name-only", `${remoteRef}...${head}`]));
  const foreignFiles = (await git(["diff", "--name-only", `${remoteRef}..${head}`])).filter((f) => !touched.has(f));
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
export async function staleBaseReason({ base, head, cwd, env = process.env, check = checkBaseFreshness }) {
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
  const more = freshness.newerCommits.length > 5 ? ` (+${freshness.newerCommits.length - 5} more)` : "";
  return `base_stale_integrate_first: head ${head} does not contain origin/${base}; newer commits: ${freshness.newerCommits.slice(0, 5).join("; ")}${more}. ${freshness.remedy}`;
}

export function parseRemoteFreshnessGuardCliArgs(argv) {
  const options = { help: false, branch: undefined, base: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      branch: { type: "string" },
      base: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "branch") { options.branch = requireTokenValue(token, parseError, { flagPattern: /^-/u }); continue; }
    if (token.name === "base") { options.base = requireTokenValue(token, parseError, { flagPattern: /^-/u }); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.branch !== undefined && options.base !== undefined) throw parseError("--branch and --base are mutually exclusive");
  if (options.branch === undefined && options.base === undefined) throw parseError("--branch <name> or --base <name> is required");
  return options;
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd(), env = process.env, gitCommand = "git" } = {}) {
  const options = parseRemoteFreshnessGuardCliArgs(argv);
  if (options.help) { stdout.write(`${USAGE}\n`); return { ok: true, help: true }; }
  if (options.base !== undefined) {
    const p = await checkBaseFreshness({ base: options.base, cwd, env, gitCommand });
    process.exitCode = emitResult(p, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: p.ok ? stdout : stderr, stderr });
    if (!p.ok) process.exitCode = process.exitCode || 1;
    return p;
  }
  const gitEnv = gitEnvNoDirOverrides(env);
  try {
    await runGit(gitCommand, ["fetch", "origin", options.branch], { ...gitEnv, LC_ALL: "C", LANGUAGE: "C" }, cwd);
  } catch (error) {
    const { message } = error as Error;
    if (!/couldn't find remote ref/u.test(message)) throw Object.assign(error as Error, { recovery: sandboxFetchRecovery(message) });
    const recovery = `When this branch has no PR and \`git rev-parse --verify --quiet refs/remotes/origin/${shellQuote(options.branch)}\` prints nothing, the branch was never pushed: skip only this check and continue with the next step of your route. Otherwise write and push nothing and hand back this refusal; operator: restore the branch on origin or close its PR.`;
    const p = { ok: false, error: "remote_branch_missing", branch: options.branch, recovery };
    process.exitCode = emitResult(p, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: stderr, stderr });
    return p;
  }
  const logOutput = await runGit(gitCommand, ["log", `HEAD..origin/${options.branch}`, "--oneline"], gitEnv, cwd);
  const newCommits = logOutput.split(/\r?\n/u).map(l => l.trim()).filter(l => l.length > 0);
  if (newCommits.length === 0) {
    const p = { ok: true, status: "up_to_date" };
    process.exitCode = emitResult(p, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
    return p;
  }
  const p = { ok: false, error: "remote_ahead", newCommits };
  process.exitCode = emitResult(p, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: stderr, stderr });
  return p;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch(e => { process.stderr.write(`${formatCliError(e)}\n`); process.exitCode = 1; });
}
