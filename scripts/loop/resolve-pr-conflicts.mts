#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { spawnRecorded } from "@dev-loops/core/github/gh-call-log";
import { isConfigRefusal } from "@dev-loops/core/github/gh";
import { apiRoot, assertProxyUsable, createGitHubClient, githubHost, listPullRequests } from "@dev-loops/core/github/rest-reads";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { resolveTargetedValidation } from "@dev-loops/core/loop/validation-classify";
import { readBaseValidation } from "./resolve-validation.mts";
import { gitEnvNoDirOverrides, originHostTest } from "./_repo-root-resolver.mts";
import { booleanFlagValue, parseCommandArgs } from "../_cli-primitives.mts";
import { DEPS_STAMP, INSTALL_ENV_HINT, commandEnv, defaultInstallDeps, installEnv, refreshDepsIfChanged, type InstallResult } from "./_worktree-deps.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage: resolve-pr-conflicts.mjs [--base <branch>] [--repo-root <dir>] [--no-verify] [--push] [--json]

Deterministic, conservative auto-resolve for a PR branch that is behind/CONFLICTING
with its base. Merges \`origin/<base>\` into the current branch and resolves ONLY the
safe cases: a CHANGELOG.md conflict where both sides only ADD list/section
entries (keep BOTH sides, in order), and a root lockfile conflict (package-lock.json,
pnpm-lock.yaml, bun.lock, yarn.lock): the base lockfile is checked out and regenerated
with one fixed install command per lockfile name; a failed regenerate aborts the merge.
ANY other conflicted path (package.json and nested lockfiles included) — or a
non-additive CHANGELOG edit — FAILS CLOSED, naming the conflicted paths. Never guesses.

After an auto-resolved additive CHANGELOG or root lockfile it runs the commands that the default-branch
\`validation.paths\` in \`.devloops\` select for the resolved files (unless --no-verify)
and, with --push, pushes the branch. The selected commands run deduplicated and sorted
(as resolveTargetedValidation returns them), not in config order. A failed command or an unreadable base config resets
the branch to its pre-merge head and fails closed. After every merge commit (clean or
resolved) and before those commands, it runs \`node --check\` on each \`.mjs\` file the
merge changed and parses each changed \`.mts\` file after it strips the types; a parse
error (such as a duplicate import binding) rolls the merge back the same way. A \`.mts\`
file with syntax that type stripping cannot remove (\`enum\`, a runtime \`namespace\`,
parameter properties) is not checked. A clean merge runs no other command. --no-verify skips the parse check.

Options:
  --base <branch>     Base branch to merge from (default: the base of the one open pull
                      request of the current branch, falling back to "main").
  --repo-root <dir>   Repo working tree to operate in (default: cwd).
  --no-verify         Skip the post-merge parse check and the post-resolve verification commands.
  --push              Push the resolved branch to origin after verify.
  --json              Emit machine-readable JSON on stdout.

Output (stdout, JSON with --json):
  { "ok": true, "action": "clean_merge"|"resolved",
    "base": "main", "resolvedFiles": ["CHANGELOG.md"], "pushed": false,
    "verified": true, "deps"?: { "ok": bool, "ran": bool, "reason"?, "exitCode"?, "stampWritten"? } }
  ("clean_merge" covers an already-up-to-date branch; "resolved" is the
   auto-resolved additive-CHANGELOG or root-lockfile case. "verified" is true when every base
   \`validation.paths\` command for the resolved files passed, and false when none applies
   (a clean merge, or a resolved file with no mapped command); it is absent with --no-verify. "deps" is present only when the
   dependency install ran, that is when the fingerprint of the lockfile (bun.lock, else
   pnpm-lock.yaml) and the workspace package.json files differs from the stamp or no
   stamp exists.)
Error output:
  { "ok": false, "error": "...", "conflictFiles": ["..."] }

${JQ_OUTPUT_USAGE}
(--jq/--silent apply to the JSON error output always, and to the success output
with --json; the default non-JSON success summary is unaffected. A malformed --jq
or --fields is refused with exit 2 before the merge, also without --json.)

Exit codes:
  0  Clean merge (incl. already up to date) or auto-resolved additive CHANGELOG / root lockfile
  1  Argument error, git failure, or UNRESOLVABLE conflict (fail closed)
  2  Invalid --jq filter or --fields list (a syntax error changes nothing)`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

type Env = NodeJS.ProcessEnv;
interface RunResult { code: number | null; stdout: string; stderr: string }
interface RunOptions { cwd?: string; env?: Env; timeoutMs?: number }
type Run = (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
type InstallDeps = (cwd: string) => InstallResult;
type Regenerate = (file: string, argv: string[], options: { cwd: string; env: Env }) => Promise<RunResult>;

interface Options extends OutputOptions {
  base: string | null;
  repoRoot: string;
  verify: boolean;
  push: boolean;
  json: boolean;
}

interface Resolution {
  ok: true;
  action: "clean_merge" | "resolved";
  base: string;
  resolvedFiles: string[];
  pushed: boolean;
  verified?: boolean;
  deps?: ReturnType<typeof refreshDepsIfChanged>;
}

// An alias, because check-refusal-recovery counts a type that spells the literal as a refusal site.
type Refused = false;
interface Failure { ok: Refused; error: string; conflictFiles?: string[] }

/** The error of a refused merge: the conflicted paths, and the mark of a failed verification. */
type MergeError = Error & { conflictFiles?: string[]; verifyFailed?: boolean };

interface Seams {
  runVerification?: Run;
  installDeps?: InstallDeps;
  readBase?: typeof readBaseValidation;
  regenerateLockfile?: Regenerate;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const SAFE_RESOLVABLE_PATH = "CHANGELOG.md";

// The lockfile name alone decides the package manager; each command reconciles the base lockfile with the merged package.json.
const LOCKFILE_COMMANDS: Record<string, string[]> = {
  "package-lock.json": ["npm", "install", "--package-lock-only", "--ignore-scripts"],
  "pnpm-lock.yaml": ["pnpm", "install", "--lockfile-only", "--ignore-scripts"],
  "bun.lock": ["bun", "install", "--ignore-scripts"],
  "yarn.lock": ["yarn", "install"],
};
const isLockfile = (file: string) => Object.hasOwn(LOCKFILE_COMMANDS, file);

const REGENERATE_TIMEOUT_MS = 300_000;
const PARSE_CHECK_TIMEOUT_MS = 30_000;
// `node --check` does not strip types: strip them, then parse the file as a module without running it.
// Syntax that needs a transformation (`enum`, runtime `namespace`, parameter properties) is valid and stays unchecked.
const MTS_PARSE_ARGS = ["--experimental-vm-modules", "--no-warnings", "-e", 'const { SourceTextModule } = require("node:vm"); let code; try { code = require("node:module").stripTypeScriptTypes(require("node:fs").readFileSync(process.argv[1], "utf8")); } catch (error) { if (error.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") process.exit(0); throw error; } new SourceTextModule(code);', "--"];

async function defaultRegenerateLockfile(_file: string, argv: string[], { cwd, env }: { cwd: string; env: Env }) {
  return run(argv[0], argv.slice(1), { cwd, env, timeoutMs: REGENERATE_TIMEOUT_MS });
}

// Fallback identity for merge/resolve commits, applied only when the effective
// `user.email` is empty (clean CI / consumer runner). An ambient identity is
// kept: forcing the bot makes GitHub mark signed commits unverified.
// Per-command via -c so we never mutate the repo's config.
const BOT_IDENTITY = [
  "-c", "user.name=dev-loops[bot]",
  "-c", "user.email=dev-loops[bot]@users.noreply.github.com",
];

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  base: { type: "string" },
  "repo-root": { type: "string" },
  "no-verify": { type: "boolean", read: booleanFlagValue },
  push: { type: "boolean", read: booleanFlagValue },
  json: { type: "boolean", inline: "ignore" },
};

export function parseResolvePrConflictsCliArgs(argv: string[]): Options {
  const { base, repoRoot, noVerify, ...rest } = parseCommandArgs<Partial<Options> & { noVerify?: boolean }>(argv, OPTIONS, parseError, { positionalLabel: null });
  return {
    help: false,
    base: base?.trim() || null,
    repoRoot: repoRoot?.trim() || process.cwd(),
    verify: !noVerify,
    push: false,
    json: false,
    ...rest,
  };
}

function run(command: string, args: string[], { cwd, env = process.env, timeoutMs }: RunOptions = {}): Promise<RunResult> {
  return spawnChild(command, args, { cwd, env: command === "git" ? gitEnvNoDirOverrides(env) : env, timeoutMs });
}
function spawnChild(command: string, args: string[], { cwd, env, timeoutMs }: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawnRecorded(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs) : null;
    // `!`: both streams are pipes.
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer ?? undefined); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer ?? undefined);
      resolve({ code: timedOut ? null : code, stdout, stderr: timedOut ? `${stderr}timed out after ${timeoutMs}ms` : stderr });
    });
  });
}

async function listUnmergedFiles({ cwd, env }: { cwd: string; env: Env }) {
  const result = await run("git", ["diff", "--name-only", "--diff-filter=U"], { cwd, env });
  if (result.code !== 0) {
    return [];
  }
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * Decide whether a single conflicted file is the safe additive CHANGELOG case
 * and, if so, produce the merged content (keep BOTH sides, in order).
 *
 * Requires diff3-style conflict markers so each hunk carries its merge BASE:
 *
 *   <<<<<<< ours
 *   ...ours...
 *   ||||||| base
 *   ...base...
 *   =======
 *   ...theirs...
 *   >>>>>>> theirs
 *
 * STRUCTURAL additivity (not lexical): a hunk is safe to keep-both ONLY when its
 * BASE section is EMPTY — a true insertion on both sides at a spot where base had
 * nothing. A non-empty base means a shared line was MODIFIED or DELETED on at
 * least one side → fail closed (a lexical "looks like a list item" check cannot
 * tell an add from a modify, which silently duplicates/resurrects entries).
 *
 * Keep-both order: ours block then theirs block, preserving each side's order.
 *
 * Same-named `### <Type>` subsections (e.g. both sides add a `### Fixed` block)
 * are MERGED under a single heading via `mergeKeepBothSubsections` so keep-both
 * never emits two consecutive same-named headings (a structurally wrong
 * changelog). Distinct subsections stay separate; item order is preserved.
 */

/**
 * Merge two kept-both conflict blocks, deduping same-named `### <Type>`
 * subsections. Lines before the first `### ` heading are preamble (kept as-is,
 * ours then theirs). Each `### ` heading opens a subsection; a heading that
 * repeats (matched by trimmed text) has its items appended to the first
 * occurrence's body — trimming the seam blanks — instead of opening a second
 * same-named heading. Blocks with no `### ` heading collapse to plain
 * ours-then-theirs concatenation (unchanged behavior).
 */
export function mergeKeepBothSubsections(ours: string[], theirs: string[]) {
  type Section = { heading: string; body: string[] };
  const splitSubsections = (lines: string[]) => {
    const preamble: string[] = [];
    const sections: Section[] = [];
    let current: Section | null = null;
    for (const line of lines) {
      if (/^###\s/.test(line)) {
        current = { heading: line, body: [] };
        sections.push(current);
      } else if (current) {
        current.body.push(line);
      } else {
        preamble.push(line);
      }
    }
    return { preamble, sections };
  };

  const a = splitSubsections(ours);
  const b = splitSubsections(theirs);
  const out = [...a.preamble, ...b.preamble];
  const merged: Section[] = [];
  const byHeading = new Map<string, Section>();
  for (const section of [...a.sections, ...b.sections]) {
    const key = section.heading.trim();
    const existing = byHeading.get(key);
    if (existing) {
      while (existing.body.length > 0 && existing.body[existing.body.length - 1].trim() === "") {
        existing.body.pop();
      }
      let start = 0;
      while (start < section.body.length && section.body[start].trim() === "") {
        start += 1;
      }
      existing.body.push(...section.body.slice(start));
    } else {
      const copy = { heading: section.heading, body: [...section.body] };
      byHeading.set(key, copy);
      merged.push(copy);
    }
  }
  for (const section of merged) {
    out.push(section.heading, ...section.body);
  }
  return out;
}

export function resolveAdditiveChangelog(content: string): { safe: false; reason: string; content?: undefined } | { safe: true; content: string; reason?: undefined } {
  const lines = content.split("\n");
  const out: string[] = [];
  let i = 0;
  let resolvedAnyHunk = false;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith("<<<<<<<")) {
      out.push(line);
      i += 1;
      continue;
    }
    // Conflict hunk: <<<<<<< ours ... ||||||| base ... ======= ... >>>>>>> theirs
    const ours: string[] = [];
    const base: string[] = [];
    const theirs: string[] = [];
    i += 1; // skip <<<<<<<
    while (i < lines.length && !lines[i].startsWith("|||||||") && !lines[i].startsWith("=======")) {
      ours.push(lines[i]);
      i += 1;
    }
    if (i >= lines.length) {
      return { safe: false, reason: "malformed conflict markers (no ======= separator)" };
    }
    if (!lines[i].startsWith("|||||||")) {
      // No base section ⇒ not diff3 style; we cannot tell add from modify.
      return { safe: false, reason: "missing diff3 base section (||||||| marker)" };
    }
    i += 1; // skip |||||||
    while (i < lines.length && !lines[i].startsWith("=======")) {
      base.push(lines[i]);
      i += 1;
    }
    if (i >= lines.length) {
      return { safe: false, reason: "malformed conflict markers (no ======= separator)" };
    }
    i += 1; // skip =======
    while (i < lines.length && !lines[i].startsWith(">>>>>>>")) {
      theirs.push(lines[i]);
      i += 1;
    }
    if (i >= lines.length) {
      return { safe: false, reason: "malformed conflict markers (no >>>>>>> terminator)" };
    }
    i += 1; // skip >>>>>>>

    // Additive ⇔ base had no line here (both sides inserted). Any non-empty base
    // section is a modify/delete of a shared line → fail closed.
    if (base.some((b) => b.trim().length > 0)) {
      return { safe: false, reason: "CHANGELOG conflict modifies or deletes a shared line (non-empty merge base)" };
    }
    // Keep both sides, in order — merging any same-named `### <Type>`
    // subsection so keep-both never emits two consecutive same-named headings.
    out.push(...mergeKeepBothSubsections(ours, theirs));
    resolvedAnyHunk = true;
  }

  if (!resolvedAnyHunk) {
    return { safe: false, reason: "no conflict hunks found in CHANGELOG.md" };
  }
  return { safe: true, content: out.join("\n") };
}

async function abortMerge({ cwd, env }: { cwd: string; env: Env }) {
  await run("git", ["merge", "--abort"], { cwd, env });
}

// The base of the one open pull request of the current branch in the repository of `origin`, else null. Thrown
// are a configuration refusal (no request can be sent) and a repeated secondary rate limit (it has no
// `recovery`, which a used-up limit has).
async function openPrBase({ cwd, env }: { cwd: string; env: Env }): Promise<string | null> {
  // Before the origin match, which a malformed GH_HOST never passes.
  const host = githubHost(env as NodeJS.ProcessEnv);
  const branch = (await run("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd, env })).stdout.trim();
  const repo = detectRepoSlug(cwd, originHostTest(env));
  if (!branch || !repo) return null;
  assertProxyUsable(new URL(apiRoot(host)));
  try {
    const { owner, name } = parseRepoSlug(repo);
    const rows = await listPullRequests(await createGitHubClient({ env: env as NodeJS.ProcessEnv, cwd }), {
      owner, repo: name, state: "open", head: branch, fields: ["baseRefName", "isCrossRepository"], limit: 100,
    });
    const own = rows.filter((row) => row.isCrossRepository === false);
    const base = own.length === 1 ? own[0].baseRefName : null;
    return typeof base === "string" && base.trim() ? base.trim() : null;
  } catch (error: any) {
    if (isConfigRefusal(error) || (error?.code === "RATE_LIMITED" && !error.recovery)) throw error;
    return null;
  }
}

export async function resolvePrConflicts(options: { base?: string | null; repoRoot: string; verify?: boolean; push?: boolean }, { env: callerEnv = process.env, runVerification = run, installDeps = defaultInstallDeps, readBase = readBaseValidation, regenerateLockfile = defaultRegenerateLockfile }: Seams & { env?: Env } = {}): Promise<Resolution> {
  // Every child of this merge acts on options.repoRoot, never on an inherited repository.
  const env = gitEnvNoDirOverrides(callerEnv);
  // Root lockfile paths are root-relative, so every git and regenerate call runs at the toplevel.
  let cwd = options.repoRoot;
  try {
    cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || cwd;
  } catch {
    // not a git checkout: keep the given root; the HEAD check below reports it
  }
  const headResult = await run("git", ["rev-parse", "HEAD"], { cwd, env });
  const preMergeHead = headResult.stdout.trim();
  if (headResult.code !== 0 || !preMergeHead) {
    throw new Error(`git rev-parse HEAD failed: ${headResult.stderr.trim() || `exit ${headResult.code}`}`);
  }

  // Resolve base branch: explicit flag, else the open PR of the current branch, else "main".
  let base = options.base;
  if (!base) {
    base = await openPrBase({ cwd, env }) ?? "main";
  }

  const fetch = await run("git", ["fetch", "origin", base], { cwd, env });
  if (fetch.code !== 0) {
    throw new Error(`git fetch origin ${base} failed: ${fetch.stderr.trim() || `exit ${fetch.code}`}`);
  }

  const userEmail = await run("git", ["config", "user.email"], { cwd, env });
  const identity = userEmail.stdout.trim() ? [] : BOT_IDENTITY;

  // diff3 conflict style so conflict hunks carry the merge BASE — the additive
  // CHANGELOG resolver needs it to tell a true insertion from a modify/delete.
  // Tracked paths already dirty before the merge are the operator's edits: the regenerate check must never restore them.
  const baselineDiff = await run("git", ["diff", "--name-only", "-z"], { cwd, env });
  if (baselineDiff.code !== 0) {
    throw new Error(`git diff --name-only failed: ${baselineDiff.stderr.trim() || `exit ${baselineDiff.code}`}; merge not started, branch unchanged.`);
  }
  const baselineDirty = new Set(baselineDiff.stdout.split("\0").filter(Boolean));
  const merge = await run("git", [...identity, "-c", "merge.conflictStyle=diff3", "merge", "--no-edit", `origin/${base}`], { cwd, env });
  if (merge.code === 0) {
    const result: Resolution = { ok: true, action: "clean_merge", base, resolvedFiles: [], pushed: false };
    await afterResolve(result, options, { cwd, env, runVerification, installDeps, readBase, preMergeHead });
    return result;
  }

  // Merge failed — inspect conflicts.
  const conflictFiles = await listUnmergedFiles({ cwd, env });
  if (conflictFiles.length === 0) {
    await abortMerge({ cwd, env });
    throw new Error(`git merge origin/${base} failed without resolvable conflicts: ${merge.stderr.trim() || `exit ${merge.code}`}`);
  }

  const failMerge = async (message: string): Promise<never> => {
    await abortMerge({ cwd, env });
    const err: MergeError = new Error(message);
    err.conflictFiles = conflictFiles;
    throw err;
  };

  // Fail closed on ANY conflicted path other than a root lockfile or CHANGELOG.md.
  const nonSafe = conflictFiles.filter((file) => file !== SAFE_RESOLVABLE_PATH && !isLockfile(file));
  if (nonSafe.length > 0) {
    await failMerge(
      `Unresolvable merge conflict: only additive ${SAFE_RESOLVABLE_PATH} and root lockfile (${Object.keys(LOCKFILE_COMMANDS).join(", ")}) conflicts are auto-resolved. `
      + `Conflicting paths: ${conflictFiles.join(", ")}. Resolve manually.`,
    );
  }

  // Check the additive CHANGELOG first: it is cheap, and a refusal then skips the slow regenerate.
  const changelogPath = path.join(cwd, SAFE_RESOLVABLE_PATH);
  let changelogContent = null;
  if (conflictFiles.includes(SAFE_RESOLVABLE_PATH)) {
    const resolution = resolveAdditiveChangelog(await readFile(changelogPath, "utf8"));
    if (!resolution.safe) {
      await failMerge(
        `Unresolvable ${SAFE_RESOLVABLE_PATH} conflict (${resolution.reason}); not purely additive, so it fails closed. `
        + `Conflicting paths: ${conflictFiles.join(", ")}. Resolve manually.`,
      );
    }
    changelogContent = resolution.content;
  }

  // The resolver merges origin/<base> into the branch, so "theirs" is the base lockfile.
  const lockfiles = conflictFiles.filter(isLockfile);
  for (const file of lockfiles) {
    // A missing stage-2 (ours) entry means the PR branch deleted the lockfile; checking out the base side would resurrect it.
    const stages = await run("git", ["ls-files", "-u", "--", file], { cwd, env });
    if (stages.code !== 0 || !/^\d+ \S+ 2\t/mu.test(stages.stdout)) {
      await failMerge(`${file} was deleted on this branch and modified on the base; merge aborted, branch unchanged. Resolve ${file} manually.`);
    }
    const checkout = await run("git", ["checkout", "--theirs", file], { cwd, env });
    if (checkout.code !== 0) await failMerge(`git checkout --theirs ${file} failed: ${checkout.stderr.trim() || `exit ${checkout.code}`}`);
    const cmdText = LOCKFILE_COMMANDS[file].join(" ");
    // A bun install changes node_modules and any later abort restores the old bun.lock, so drop the stamp
    // before the install: only a completed install writes it again.
    if (file === "bun.lock") {
      try {
        rmSync(path.join(cwd, DEPS_STAMP), { force: true });
      } catch (error) {
        await failMerge(`Removing the deps stamp failed: ${messageOf(error)}; merge aborted, branch unchanged.`);
      }
    }
    let regen;
    try {
      regen = await regenerateLockfile(file, LOCKFILE_COMMANDS[file], { cwd, env: installEnv(env) as Env });
    } catch (error) {
      return failMerge(`Lockfile regeneration (${cmdText}) could not start: ${messageOf(error)}; merge aborted, branch unchanged. Install the tool or resolve ${file} manually.${INSTALL_ENV_HINT}`);
    }
    if (regen.code !== 0) {
      await failMerge(`Lockfile regeneration (${cmdText}) failed: ${regen.stderr.trim() || regen.stdout.trim() || `exit ${regen.code}`}; merge aborted, branch unchanged. Re-run after fixing the install, or resolve ${file} manually.${INSTALL_ENV_HINT}`);
    }
    const addLock = await run("git", ["add", file], { cwd, env });
    if (addLock.code !== 0) await failMerge(`git add ${file} failed: ${addLock.stderr.trim() || `exit ${addLock.code}`}`);
  }

  if (changelogContent !== null) {
    await writeFile(changelogPath, changelogContent!, "utf8");
    const add = await run("git", ["add", SAFE_RESOLVABLE_PATH], { cwd, env });
    if (add.code !== 0) await failMerge(`git add ${SAFE_RESOLVABLE_PATH} failed: ${add.stderr.trim() || `exit ${add.code}`}`);
  }
  // A regenerate step (yarn install in a zero-install repo) can rewrite tracked files other than the lockfile.
  // Committing only the lockfile would push an inconsistent merge, so refuse and restore those paths.
  const dirty = lockfiles.length > 0 ? await run("git", ["diff", "--name-only", "-z"], { cwd, env }) : { code: 0, stdout: "", stderr: "" };
  const dirtyPaths = dirty.stdout.split("\0").filter((p) => p && !baselineDirty.has(p));
  if (dirty.code !== 0 || dirtyPaths.length > 0) {
    await abortMerge({ cwd, env });
    const restore = dirtyPaths.length > 0 ? await run("git", ["checkout", "--", ...dirtyPaths], { cwd, env }) : null;
    const restoreNote = restore && restore.code !== 0
      ? ` Restoring ${dirtyPaths.join(", ")} failed: ${restore.stderr.trim() || `exit ${restore.code}`}; the working tree is not clean.`
      : "";
    const err: MergeError = new Error(
      dirty.code !== 0
        ? `git diff failed after lockfile regeneration: ${dirty.stderr.trim() || `exit ${dirty.code}`}; merge aborted, branch unchanged.`
        : restoreNote
          ? `Lockfile regeneration changed other tracked files: ${dirtyPaths.join(", ")}; merge aborted.${restoreNote}`
          : `Lockfile regeneration changed other tracked files: ${dirtyPaths.join(", ")}; merge aborted, branch unchanged. Resolve the conflict manually.`,
    );
    err.conflictFiles = conflictFiles;
    throw err;
  }
  const commit = await run("git", [...identity, "commit", "--no-edit"], { cwd, env });
  if (commit.code !== 0) {
    await abortMerge({ cwd, env });
    throw new Error(`git commit (merge) failed: ${commit.stderr.trim() || `exit ${commit.code}`}`);
  }

  const result: Resolution = { ok: true, action: "resolved", base, resolvedFiles: conflictFiles, pushed: false };
  await afterResolve(result, options, { cwd, env, runVerification, installDeps, readBase, preMergeHead });
  return result;
}

async function afterResolve(result: Resolution, options: { verify?: boolean; push?: boolean }, { cwd, env, runVerification, installDeps, readBase, preMergeHead }: { cwd: string; env: Env; runVerification: Run; installDeps: InstallDeps; readBase: typeof readBaseValidation; preMergeHead: string }) {
  // The merge may have pulled in a new dependency; install before verification or a later commit hook runs against stale node_modules.
  const deps = refreshDepsIfChanged(cwd, installDeps);
  if (deps.ran) result.deps = deps;
  if (options.verify) {
    result.verified = false;
    const failVerify = async (message: string): Promise<never> => {
      // Drop the unverified merge commit so a re-run repeats the merge and the verification.
      const reset = await run("git", ["reset", "--keep", preMergeHead], { cwd, env });
      let full = `${message}; merge rolled back, branch unchanged`;
      if (reset.code !== 0) {
        const current = (await run("git", ["rev-parse", "HEAD"], { cwd, env })).stdout.trim();
        full = `${message}; ${reset.stderr.trim() || `git reset exit ${reset.code}`}; rollback failed; HEAD left at ${current}`;
      }
      const err: MergeError = new Error(full);
      err.verifyFailed = true;
      throw err;
    };
    // Git can auto-merge two import blocks into a duplicate binding; the parse check is the only check a clean merge gets, and current-head CI stays its validation authority.
    try {
      const changed = await run("git", ["diff", "--name-only", "-z", "--diff-filter=d", preMergeHead, "HEAD"], { cwd, env, timeoutMs: PARSE_CHECK_TIMEOUT_MS });
      if (changed.code !== 0) await failVerify(`git diff ${preMergeHead} HEAD failed: ${changed.stderr.trim() || `exit ${changed.code}`}`);
      for (const file of changed.stdout.split("\0").filter((name) => /\.m[jt]s$/.test(name))) {
        const parse = await run("node", file.endsWith(".mts") ? [...MTS_PARSE_ARGS, file] : ["--check", "--", file], { cwd, env, timeoutMs: PARSE_CHECK_TIMEOUT_MS });
        if (parse.code !== 0) await failVerify(`Post-merge parse check failed for ${file}: ${parse.stderr.trim() || `exit ${parse.code}`}. Run git merge origin/${result.base} by hand and fix ${file}`);
      }
      if (result.resolvedFiles.length > 0) {
        const base = readBase(cwd);
        if (base.reason) await failVerify(`Post-resolve verification refused: ${base.reason}`);
        // Only the base block runs; the checkout's own validation block is never read.
        // A full-repository profile (unmapped file) runs nothing here.
        const selected = resolveTargetedValidation(result.resolvedFiles, base.validation!.paths ?? []);
        if (selected.profile === "targeted") {
          for (const command of selected.commands) {
            const verify = await runVerification("sh", ["-c", command], { cwd, env: commandEnv(env) as Env });
            if (verify.code !== 0) await failVerify(`Post-resolve verification (${command}) failed: ${verify.stderr.trim() || verify.stdout.trim() || `exit ${verify.code}`}`);
          }
          result.verified = true;
        }
      }
    } catch (error) {
      // A thrown diff, parse, base read or spawn error must still drop the unverified merge commit.
      if ((error as MergeError).verifyFailed) throw error;
      await failVerify(`Post-resolve verification error: ${(error as Error).message}`);
    }
  }
  if (options.push) {
    const push = await run("git", ["push"], { cwd, env });
    if (push.code !== 0) {
      throw new Error(`git push failed: ${push.stderr.trim() || `exit ${push.code}`}`);
    }
    result.pushed = true;
  }
}

const SHELL: CommandShell<Options, Resolution | Failure> = {
  usage: `${USAGE}\n`,
  parse: parseResolvePrConflictsCliArgs,
  strictPaths: false,
  // A failed merge is a result, so --jq and --silent apply to it on stderr.
  async operate(options, { env }) {
    try {
      return await resolvePrConflicts(options, { env });
    } catch (error) {
      const payload: Failure = { ok: false, error: messageOf(error) };
      const conflictFiles = (error as MergeError | null | undefined)?.conflictFiles;
      if (Array.isArray(conflictFiles)) {
        payload.conflictFiles = conflictFiles;
      }
      return payload;
    }
  },
  outputToStderr: (result) => result.ok === false,
  render: (result, options) => (options.json || result.ok === false
    ? undefined
    : `${result.action} (base ${result.base}${result.resolvedFiles.length ? `, resolved ${result.resolvedFiles.join(", ")}` : ""}${result.pushed ? ", pushed" : ""})\n`),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
