#!/usr/bin/env node
/**
 * CLI wrapper for the `postMerge.actions` runner.
 *
 * Runs a repo's declared `postMerge.actions` (`.devloops`) sequentially, in
 * declared order, with cwd set to the resolved MAIN checkout — never the
 * ambient process cwd. `--repo-root` is only a starting point: this CLI
 * re-derives the actual main checkout via `git worktree list` +
 * `parseMainWorktreePath` (the same resolver `ui-review-provision.mjs` and
 * the Pi post-merge hook uses), so an invocation from inside a worktree
 * still lands on the checkout the config/actions apply to.
 *
 * Changed-file scoping (`onlyIfChanged`) resolves the merged PR's changed
 * paths from the file list of the pull request when `--pr` is given; a missing
 * PR number or a failed read
 * bypasses scoping (every `onlyIfChanged` action runs unscoped) with a stated
 * reason, never a silent skip (AC5).
 *
 * SECURITY: `run`/`verify` come from the repo's own committed `.devloops`
 * (same trust level as `uiReview.run.command`) and are executed VERBATIM —
 * this CLI never interpolates PR titles, branch names, changed-file paths, or
 * verify output into a command string.
 */
import { execFileSync, spawn } from "node:child_process";
import { createGitHubClient, listPullRequestFiles } from "@dev-loops/core/github/ci-reads";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { loadDevLoopConfig, resolvePostMergeActions } from "@dev-loops/core/config";
import { runPostMergeActions } from "@dev-loops/core/loop/run-post-merge-actions";
import { parseMainWorktreePath } from "@dev-loops/core/loop/worktree-guard";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";

const USAGE = `Usage:
  run-post-merge-actions.mjs --repo-root <p> [--pr <n>]
Run a repo's declared postMerge.actions (.devloops) sequentially, in order,
after the dev-loop's merge succeeds.
Required:
  --repo-root <p>   Absolute path to a checkout in the repo (the main checkout
                     is re-derived via \`git worktree list\`).
Optional:
  --pr <n>          Merged PR number; resolves onlyIfChanged scoping via
                     the file list of the PR. Absent scoping bypasses
                     onlyIfChanged actions (they run unscoped) with a warning.
                     The repository is GH_REPO, else the origin remote. In a
                     fork checkout, set GH_REPO to the base repository.
  -h, --help        Show this help.
Output (stdout, JSON):
  { "ok": bool, "results": [{ "name", "status": "ok"|"skipped"|"failed", "detail" }] }
Exit code: non-zero when any action failed; zero when all ran or were skipped cleanly.

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

type Options = { help: boolean; repoRoot?: string; pr?: number; jq?: string; silent?: boolean; fields?: string };

function parsePositiveInt(value: string, flag: string) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw parseError(`${flag} must be a positive integer`);
  return n;
}

export function parseRunPostMergeActionsCliArgs(argv: string[]) {
  const options: Options = { help: false };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      "repo-root": { type: "string" },
      pr: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo-root") {
      options.repoRoot = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePositiveInt(requireTokenValue(token, parseError, { flagPattern: /^-/u }), "--pr");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.help) return options;
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  return options;
}

/** Resolve the main checkout from a starting checkout path — never trust cwd. */
function resolveMainCheckout(repoRoot: string) {
  try {
    const listing = execFileSync("git", ["worktree", "list"], { cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return parseMainWorktreePath(listing) ?? repoRoot;
  } catch {
    return repoRoot;
  }
}

// Holds the one repeat after a secondary rate limit, which first waits 30 s.
const PR_FILES_TIMEOUT_MS = 90_000;
// GitHub lists no more files of a pull request.
const MAX_PR_FILES = 3000;

/**
 * The repository of the merged PR: `GH_REPO` (`[host/]owner/name`), else the origin remote. No other remote
 * counts. On the origin remote, the `GH_HOST` host and an SSH host alias (no dot, or `github.com-…`) count.
 */
function targetRepo(cwd: string) {
  const ghHost = process.env.GH_HOST?.trim().toLowerCase() || "github.com";
  const named = process.env.GH_REPO?.trim();
  let slug = detectRepoSlug(cwd, (host) => host === ghHost || !host.includes(".") || host.startsWith("github.com-") || (ghHost === "github.com" && host === "ssh.github.com"));
  if (named) {
    const parts = named.split("/");
    // The client asks `ghHost` only, so a repository of another host stays unresolved.
    slug = parts.length === 3 && parts[0].toLowerCase() === ghHost ? parts.slice(1).join("/") : named;
  }
  if (!slug) throw new Error("the origin remote names no GitHub repository");
  const { owner, name } = parseRepoSlug(slug, { errorMessage: "GH_REPO names no repository of this GitHub host" });
  return { owner, repo: name };
}

/** The merged PR's changed file paths, bounded. A failed or cut list is unavailable, never partial. */
async function resolveChangedPaths(cwd: string, pr: number | undefined) {
  if (pr === undefined) return { changedPaths: null, reason: "no PR number" };
  try {
    const target = { ...targetRepo(cwd), pr, perPage: 100 };
    const client = await createGitHubClient({ env: gitEnvNoDirOverrides(), cwd, signal: AbortSignal.timeout(PR_FILES_TIMEOUT_MS) });
    const changedPaths: string[] = [];
    for (let page = 1; ; page += 1) {
      const files = await listPullRequestFiles(client, { ...target, page });
      if (!Array.isArray(files)) throw new Error("the answer of GitHub is not a file list");
      changedPaths.push(...files.map((file: { filename: string }) => file.filename));
      if (changedPaths.length >= MAX_PR_FILES) throw new Error(`GitHub lists at most ${MAX_PR_FILES} files of a pull request`);
      if (files.length < 100) return { changedPaths, reason: null };
    }
  } catch (error) {
    return { changedPaths: null, reason: `the changed files of PR #${pr} could not be read: ${(error as Error).message}` };
  }
}

/** Run `command` in `cwd`, bounded by `timeoutMs`. Never throws. */
function exec(command: string, { cwd, timeoutMs }: { cwd: string; timeoutMs: number }): Promise<{ code: number | null; killed: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env: gitEnvNoDirOverrides(), shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, killed, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, killed, stdout, stderr: err.message ?? String(err) });
    });
  });
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseRunPostMergeActionsCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr }) ?? preflightJqFilter(options.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  const mainCheckout = resolveMainCheckout(options.repoRoot as string);
  const { config } = await loadDevLoopConfig({ repoRoot: mainCheckout });
  const actions = resolvePostMergeActions(config);

  // No postMerge.actions declared: stay completely silent (no stdout, exit 0) so a
  // repo without this family produces zero observable output from the harness hooks
  // that shell out to this script (AC: zero new commands/log lines when unconfigured).
  if (actions.length === 0) return;

  const { changedPaths, reason } = await resolveChangedPaths(mainCheckout, options.pr);
  const result = await runPostMergeActions(
    { actions, changedPaths, changedPathsUnavailableReason: reason ?? "unknown reason", cwd: mainCheckout },
    { exec, log: (msg) => stderr.write(`[run-post-merge-actions] ${msg}\n`) },
  );
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
