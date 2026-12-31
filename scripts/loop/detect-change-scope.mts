#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import process from "node:process";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { DIFF_ISOLATION_FLAGS } from "../lib/git-delta.mts";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { isScopeCountExcluded, isVersionOnlyManifestChange } from "@dev-loops/core/loop/gate-dispatch-policy";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import type { CommandIo, CommandShell, OutputOptions } from "../lib/jq-output.mts";

interface Options extends OutputOptions {
  base?: string;
  head?: string;
}

/** The refs of one diff and the checkout that it runs in. */
interface DiffTarget {
  base?: string | null;
  head?: string | null;
  cwd?: string | null;
}

interface Scope {
  ok: boolean;
  filesChanged: number;
  linesChanged: number;
  error?: string;
}

const USAGE = `Usage: detect-change-scope.mjs [--base <ref>] [--head <ref>]
Detect change scope from git diff (base...head when both are set). The counts and eligibleForLightMode are informational;
startup and gate dispatch decide light-mode eligibility through lightModeCapState.
filesChanged/linesChanged skip SCOPE_COUNT_EXCLUDE_GLOBS paths (changes/*.md,
.claude/{skills,agents,commands}/**); see ADR 0108.
Options:
  --base <ref>   Override base ref (default: HEAD~1)
  --head <ref>   Override head ref; ignored unless --base is also set
  --help, -h     Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, base: { type: "string" }, head: { type: "string" } };

function parseCliArgs(argv: string[]): Options {
  return parseCommandArgs<Options>(argv, OPTIONS, buildParseError(USAGE), { positionalLabel: null });
}
// Parses `git diff --numstat -z`, skipping SCOPE_COUNT_EXCLUDE_GLOBS paths. A
// rename record is `a\td\t\0old\0new\0` and is skipped only when both paths are
// excluded (fail closed). Binary `-\t-` counts as one file with zero lines.
export function parseGitNumstat(output: string) {
  const tokens = output.split("\0");
  let filesChanged = 0;
  let linesChanged = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tokens[i]);
    if (!match) continue;
    const paths = match[3] === "" ? [tokens[++i], tokens[++i]] : [match[3]];
    const lines = (Number(match[1]) || 0) + (Number(match[2]) || 0);
    if (paths.every(isScopeCountExcluded)) continue;
    filesChanged += 1;
    linesChanged += lines;
  }
  return { filesChanged, linesChanged };
}
// Isolated from ambient GIT_DIR/GIT_WORK_TREE (gitEnvNoDirOverrides) and
// diff-config drift (DIFF_ISOLATION_FLAGS), matching detectMergeBaseChangedFiles:
// an inherited GIT_DIR/GIT_WORK_TREE would otherwise resolve this diff against a
// DIFFERENT repo than `cwd`, letting a poisoned env under-report scope and
// fail-OPEN the light-mode size cap this function feeds.
function detectScope({ base, head, cwd }: DiffTarget = {}): Scope {
  let diffArgs = [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--numstat", "-z"];
  if (base && head) {
    diffArgs.push(`${base}...${head}`);
  } else if (base) {
    diffArgs.push(base);
  } else {
    diffArgs.push("HEAD~1..HEAD");
  }
  let output;
  try {
    output = execFileSync("git", diffArgs, { encoding: "utf8", maxBuffer: 1_000_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides() });
  } catch (err) {
    return { ok: false, filesChanged: 0, linesChanged: 0, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, ...parseGitNumstat(output) };
}
function isEligibleForLightMode(scope: Pick<Scope, "filesChanged" | "linesChanged">, threshold: { maxFiles: number; maxLines: number }) {
  return scope.filesChanged <= threshold.maxFiles && scope.linesChanged <= threshold.maxLines;
}
/**
 * List changed files for the merge-base (three-dot `base...head`) diff — the
 * fact the GATE-EXEC-PROPORTIONALITY risk-path floor needs at merge-gate re-verify
 * time (detect-checkpoint-evidence.mjs). Fails CLOSED: `{ ok: false, files: null }`
 * on a missing base/head or any git failure, never a silently-empty list.
 *
 * Isolated from ambient `GIT_DIR`/`GIT_WORK_TREE` (`gitEnvNoDirOverrides`)
 * and diff-config drift (`DIFF_ISOLATION_FLAGS`), matching the worktree-bound
 * reads in scripts/lib/git-delta.mjs: an inherited `GIT_DIR`/`GIT_WORK_TREE`
 * would otherwise resolve this diff against a DIFFERENT repo than `cwd`, so a
 * poisoned env could return a clean path list and fail-OPEN the risk-path
 * floor this function feeds.
 */
function detectMergeBaseChangedFiles({ base, head, cwd }: DiffTarget = {}) {
  if (!base || !head) {
    return { ok: false, files: null, error: "base and head are required for merge-base changed-files detection" };
  }
  let output;
  try {
    output = execFileSync(
      "git",
      [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--name-only", "-z", "--no-renames", `${base}...${head}`],
      { encoding: "utf8", maxBuffer: 10_000_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides() },
    );
  } catch (err) {
    return { ok: false, files: null, error: err instanceof Error ? err.message : String(err) };
  }
  const files = output.split("\0").filter((l) => l.length > 0);
  return { ok: true, files };
}
/**
 * Changed `package.json` paths in the merge-base (`base...head`) diff whose
 * change is limited to `version` and the first-party pins
 * (isVersionOnlyManifestChange). One shared helper for the dispatch decision and
 * the merge-gate re-verify. Fails CLOSED: a missing base or head, an added,
 * deleted, renamed or symlinked manifest, or any failed read leaves that file out
 * (no exemption); a failed diff returns `[]`.
 */
function detectVersionOnlyManifests({ base, head, cwd }: DiffTarget = {}) {
  if (!base || !head) return [];
  const git = (args: string[]) => execFileSync("git", [...DIFF_ISOLATION_FLAGS, ...args], {
    encoding: "utf8", maxBuffer: 10_000_000, timeout: 30_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides(),
  });
  let tokens;
  try {
    tokens = git(["diff", "--raw", "--no-abbrev", "-z", "--no-renames", `${base}...${head}`]).split("\0");
  } catch {
    return [];
  }
  const exempt = [];
  // -z raw records: `:<oldmode> <newmode> <oldsha> <newsha> <status>` NUL `<path>` NUL
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha, status] = tokens[i].slice(1).split(" ");
    const file = tokens[i + 1];
    if (status !== "M" || oldMode !== "100644" || newMode !== "100644") continue;
    if (file !== "package.json" && !file.endsWith("/package.json")) continue;
    try {
      if (isVersionOnlyManifestChange(git(["cat-file", "blob", oldSha]), git(["cat-file", "blob", newSha]))) exempt.push(file);
    } catch {
      // unreadable blob: no exemption for this file
    }
  }
  return exempt;
}
async function operate(opts: Options) {
  const scope = detectScope(opts);
  let threshold = { maxFiles: 3, maxLines: 200 };
  let eligible = false;
  try {
    const { loadDevLoopConfigStrict } = await import("@dev-loops/core/config");
    const { resolveLightMode } = await import("@dev-loops/core/loop/gate-dispatch-policy");
    const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(process.cwd()) });
    const lightMode = resolveLightMode(config);
    if (lightMode && scope.ok !== false) {
      threshold = { maxFiles: lightMode.maxFiles, maxLines: lightMode.maxLines };
      eligible = isEligibleForLightMode(scope, threshold);
    }
  } catch (error) {
    // Any other failure leaves the change ineligible for light mode.
    if ((error as { code?: string }).code === "config_load_failed") throw error;
  }
  return { ...scope, eligibleForLightMode: eligible, threshold };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate,
  formatError: (error) => formatCliError(error, { usage: USAGE }),
  // A parsed run exits 0 also when the git diff failed (`ok: false` in the result). Only a falsy --jq with --silent exits 1.
  exitCode: (result, options, code) => (result.ok === false && code === 1 && !(options.jq !== undefined && options.silent) ? 0 : code),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
// Changed paths from `base` to the working tree (committed plus uncommitted), isolated like the merge-base reader.
function detectWorkingTreeChangedFiles({ base, cwd }: DiffTarget = {}) {
  let output;
  try {
    output = execFileSync(
      "git",
      // cast: a missing base fails the git start, which returns the error below.
      [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--name-only", "-z", "--no-renames", base as string],
      { encoding: "utf8", maxBuffer: 10_000_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides() },
    );
  } catch (err) {
    return { ok: false, files: null, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, files: output.split("\0").filter((l) => l.length > 0) };
}

export { runCli, detectScope, detectMergeBaseChangedFiles, detectVersionOnlyManifests, detectWorkingTreeChangedFiles, isEligibleForLightMode };
