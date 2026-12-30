#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  interpretReviewerLoopState,
  normalizeReviewerSnapshot,
} from "@dev-loops/core/loop/reviewer-loop-state";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";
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
export function parseDetectReviewerCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      input: { type: "string" },
      repo: { type: "string" },
      pr: { type: "string" },
      "review-requested": { type: "string" },
      "local-state": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    inputPath: undefined,
    repo: undefined,
    pr: undefined,
    reviewRequestedOverride: undefined,
    localStatePath: undefined,
    help: false,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw new Error(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "input") {
      options.inputPath = requireTokenValue(token);
      continue;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token));
      continue;
    }
    if (token.name === "review-requested") {
      options.reviewRequestedOverride = parseBool(
        requireTokenValue(token),
        "--review-requested",
      );
      continue;
    }
    if (token.name === "local-state") {
      options.localStatePath = requireTokenValue(token);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t))) continue;
    throw new Error(`Unknown argument: ${token.rawName}`);
  }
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
export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh" } = {},
) {
  const options = parseDetectReviewerCliArgs(argv);
  if (options.help) { stdout.write(HELP); return; }
  let snapshot;
  if (options.inputPath) {
    const text = await readFile(options.inputPath, "utf8");
    snapshot = normalizeReviewerSnapshot(parseJsonText(text));
  } else {
    snapshot = await autoDetectReviewerSnapshot(options, { env, ghCommand });
  }
  const interpretation = interpretReviewerLoopState(snapshot);
  process.exitCode = emitResult(
    { ok: true, snapshot, state: interpretation.state, allowedTransitions: interpretation.allowedTransitions, nextAction: interpretation.nextAction },
    { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr },
  );
}
if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => { process.stderr.write(`${formatCliError(error)}\n`); process.exitCode = 1; });
}
