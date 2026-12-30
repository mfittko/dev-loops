#!/usr/bin/env node
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { assertGhSuccess, parseCommandArgs, parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

interface Options extends OutputOptions {
  repo?: string;
  pr?: number | string;
}

/** The repository and PR number that the parser requires. */
interface Target {
  repo: string;
  pr: number;
}

const USAGE = `Usage: detect-internal-only-pr.mjs --repo <owner/name> --pr <number>
Detect whether a PR only touches internal tooling files (scripts, docs, tests, config)
and should suppress external Copilot review. The patterns come from internalPathPatterns
in the loaded dev-loop config (.devloops over the shipped defaults).

Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Output (stdout, JSON):
  { "ok": true, "internalOnly": true|false, "files": ["path1", "path2", ...],
    "reason": "...", "repo": "...", "pr": N }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();

function buildPatternMatchers(patterns: string[]) {
  return patterns.map(p => {
    try {
      return new RegExp(p);
    } catch {
      return null;
    }
  }).filter(r => r !== null);
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } };

export function parseCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (options.repo !== undefined) options.repo = options.repo.trim();
  if (options.pr !== undefined) options.pr = parsePrNumber(String(options.pr), parseError);
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("detect-internal-only-pr requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

async function fetchPrFiles({ repo, pr }: Target, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const result = await runChild(
    ghCommand,
    ["pr", "view", String(pr), "--repo", repo, "--json", "files", "--jq", ".files[].path"],
    env,
  );
  assertGhSuccess(result);
  const paths = result.stdout.trim().split("\n").filter(Boolean);
  return paths;
}

/**
 * Detect whether a PR is internal-only using a configurable whitelist.
 *
 * Single-whitelist logic:
 * - If ALL changed files match at least one internal pattern → internalOnly=true
 * - If ANY changed file doesn't match any pattern → internalOnly=false
 * - No blacklist needed — a non-matching file is consumer-facing by definition.
 */
export async function detectInternalOnly(options: Target, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  // Strict: a broken .devloops throws config_load_failed instead of falling back to the shipped patterns.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(process.cwd()) });
  const matchers = buildPatternMatchers(config.internalPathPatterns ?? []);
  const files = await fetchPrFiles(options, { env, ghCommand, runChild });

  if (files.length === 0) {
    return {
      ok: true,
      internalOnly: false,
      files: [],
      reason: "No files changed; cannot determine internal-only status",
      repo: options.repo,
      pr: options.pr,
    };
  }

  // Single whitelist: any non-matching file → NOT internal-only
  const nonMatching = files.filter(f => !matchers.some(r => r.test(f)));
  if (nonMatching.length > 0) {
    return {
      ok: true,
      internalOnly: false,
      files,
      reason: `Consumer-facing file(s) changed: ${nonMatching.join(", ")}`,
      repo: options.repo,
      pr: options.pr,
    };
  }

  return {
    ok: true,
    internalOnly: true,
    files,
    reason: `All ${files.length} changed file(s) are internal tooling only (scripts/docs/tests/config)`,
    repo: options.repo,
    pr: options.pr,
  };
}

const SHELL: CommandShell<Options, unknown> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  // cast: the parser refuses a call without a repository and a PR number.
  operate: (options, { env, ghCommand }) => detectInternalOnly(options as Target, { env, ghCommand }),
  formatError: formatCliError,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { buildPatternMatchers, runCli };
