#!/usr/bin/env node
import process from "node:process";
import { ghSync } from "@dev-loops/core/github/gh-call-log";
import { interpretTrackerLoopState } from "@dev-loops/core/loop/tracker-first-loop-state";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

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
const OPTIONS = { ...COMMAND_OPTIONS, repo: { type: "string" }, issue: { type: "string" } };

function parseCliArgs(argv) {
  const opts = parseCommandArgs(argv, OPTIONS, buildParseError(USAGE), { positionalLabel: null });
  // A plain Error: this refusal has no usage hint.
  if (!opts.help && (!opts.repo || !opts.issue)) throw new Error("--repo and --issue required");
  return opts;
}

function detectTrackerState({ repo, issue }) {
  let rawState = "";
  let prContext = null;
  try {
    const issueJson = ghSync(
      ["issue", "view", String(issue), "--repo", repo, "--json", "state,title", "--jq", ".state"],
      { encoding: "utf8" }
    ).trim();
    rawState = issueJson;
    try {
      const prJson = ghSync(
        ["pr", "list", "--repo", repo, "--search", `${issue} in:body`, "--state", "open", "--json", "number,state,headRefName", "--jq", ".[0]"],
        { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }
      ).trim();
      if (prJson) prContext = JSON.parse(prJson);
    } catch {
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`gh command failed: ${message}`);
  }
  return interpretTrackerLoopState({ trackerState: rawState, prContext });
}

const SHELL = {
  usage: USAGE,
  parse: parseCliArgs,
  operate: detectTrackerState,
  strictPaths: false,
};

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
export { runCli };
