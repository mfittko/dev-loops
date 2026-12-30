#!/usr/bin/env node
import process from "node:process";
import { ghSync } from "@dev-loops/core/github/gh-call-log";
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import { interpretTrackerLoopState } from "@dev-loops/core/loop/tracker-first-loop-state";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage: detect-tracker-first-loop-state.mjs --repo <owner/name> --issue <number>
Detect tracker-first loop state for a GitHub issue.
Options:
  --repo <owner/name>   GitHub repository slug
  --issue <number>      GitHub issue number
  --help, -h            Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;
interface Options extends OutputOptions {
  repo?: string;
  issue?: number | string;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, issue: { type: "string" } };

function parseCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const opts = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (opts.help) return opts;
  opts.repo = opts.repo?.trim();
  // A plain Error: this refusal has no usage hint.
  if (!opts.repo || !opts.issue) throw new Error("--repo and --issue required");
  opts.issue = parseIssueNumber(String(opts.issue), parseError);
  try {
    parseRepoSlug(opts.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return opts;
}

async function detectTrackerState({ repo, issue }: Options, { env }: { env: NodeJS.ProcessEnv }) {
  let rawState = "";
  let prContext = null;
  try {
    // cast: the parser refuses a call without a repository and an issue.
    rawState = (await viewIssue({ repo: repo as string, issue: issue as number, fields: "state" }, { env })).issue.state;
    try {
      const prJson = String(ghSync(
        // cast: the parser refuses a call without a repository.
        ["pr", "list", "--repo", repo as string, "--search", `${issue} in:body`, "--state", "open", "--json", "number,state,headRefName", "--jq", ".[0]"],
        { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], env }
      )).trim();
      if (prJson) prContext = JSON.parse(prJson);
    } catch (err) {
      // A failed search reads as no linked PR; a missing gh program is an error.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw err;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`gh command failed: ${message}`);
  }
  return interpretTrackerLoopState({ trackerState: rawState, prContext });
}

const SHELL: CommandShell<Options, unknown> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate: detectTrackerState,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
export { runCli };
