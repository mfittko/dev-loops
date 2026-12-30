#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseCommandArgs, parsePrNumber } from "../_cli-primitives.mts";
import { formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  interpretReviewerLoopState,
  normalizeReviewerSnapshot,
} from "@dev-loops/core/loop/reviewer-loop-state";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
import { autoDetectReviewerSnapshot } from "./_reviewer-loop-snapshot.mts";
const HELP = `Usage: detect-reviewer-loop-state.mjs [--input <path> | --repo <owner/name> --pr <number>] [--review-requested <true|false>] [--local-state <path>]
Detect reviewer loop state for a pull request.
Modes:
  --input <path>                Interpret a JSON snapshot from file
  --repo <owner/name> --pr <n>  Auto-detect state from GitHub PR
Options (auto-detect mode only):
  --review-requested <bool>     Override review-requested detection (true/false)
  --local-state <path>          Path to local state file for snapshot merging
Reviewer scope is auto-resolved from PR requested reviewers.

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;
function parseBool(value, flag) {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${flag} must be true or false`);
}
const OPTIONS = {
  ...COMMAND_OPTIONS,
  input: { type: "string" },
  repo: { type: "string" },
  pr: { type: "string" },
  "review-requested": { type: "string" },
  "local-state": { type: "string" },
};
export function parseDetectReviewerCliArgs(argv) {
  const { input, reviewRequested, localState, ...options } = parseCommandArgs(argv, OPTIONS, null, { positionalLabel: null });
  if (options.help) return options;
  options.inputPath = input;
  options.localStatePath = localState;
  if (options.repo !== undefined) options.repo = options.repo.trim();
  if (options.pr !== undefined) options.pr = parsePrNumber(options.pr);
  if (reviewRequested !== undefined) options.reviewRequestedOverride = parseBool(reviewRequested, "--review-requested");
  if (options.inputPath !== undefined) {
    if (options.repo !== undefined || options.pr !== undefined) {
      throw new Error("Choose exactly one input source: --input <path> or --repo/--pr auto-detect");
    }
    const hasInputOnlyConflict = options.localStatePath !== undefined
      || options.reviewRequestedOverride !== undefined;
    if (hasInputOnlyConflict) {
      throw new Error("--input cannot be combined with --review-requested or --local-state");
    }
    return options;
  }
  const hasRepo = options.repo !== undefined;
  const hasPr = options.pr !== undefined;
  if (hasRepo || hasPr) {
    if (!hasRepo || !hasPr) {
      throw new Error("Auto-detect mode requires both --repo <owner/name> and --pr <number>");
    }
    parseRepoSlug(options.repo);
  } else {
    throw new Error("Provide either --input <path> or --repo <owner/name> --pr <number>");
  }
  return options;
}
async function operate(options, { env, ghCommand }) {
  let snapshot;
  if (options.inputPath) {
    const text = await readFile(options.inputPath, "utf8");
    snapshot = normalizeReviewerSnapshot(parseJsonText(text));
  } else {
    snapshot = await autoDetectReviewerSnapshot(options, { env, ghCommand });
  }
  const interpretation = interpretReviewerLoopState(snapshot);
  return { ok: true, snapshot, state: interpretation.state, allowedTransitions: interpretation.allowedTransitions, nextAction: interpretation.nextAction };
}
const SHELL = {
  usage: HELP,
  parse: parseDetectReviewerCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
