#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mts";
import {
  buildParseError,
  formatCliError,
  isDirectCliRun,
  parseJsonText,
} from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { loadDevLoopConfigStrict, resolveEffectiveCopilotRoundCap, resolveRefinement } from "@dev-loops/core/config";
import {
  interpretLoopState,
  normalizeSnapshot,
  summarizeLoopInterpretation,
} from "@dev-loops/core/loop/copilot-loop-state";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { autoDetectSnapshot } from "./_copilot-loop-snapshot.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
const USAGE = `Usage:
  detect-copilot-loop-state.mjs --repo <owner/name> --pr <number>
  detect-copilot-loop-state.mjs --input <path>
Detect or interpret the current Copilot-loop state.
Modes:
  Auto-detect  Fetch live PR/GitHub facts and interpret loop state.
               Requires: --repo, --pr
  Snapshot     Interpret a pre-built snapshot JSON without any gh calls.
               Requires: --input
Required (auto-detect mode):
  --repo <owner/name>                        Repository slug (e.g. owner/repo)
  --pr <number>                              Pull request number
Required (snapshot mode):
  --input <path>                             Path to snapshot JSON file
Optional (either mode):
  --lightweight   This PR is light-dispatched (#1210): compose the Copilot
                  round cap with localImplementation.lightMode.maxCopilotRounds
                  (default 1) via min(lightMode.maxCopilotRounds,
                  refinement.maxCopilotRounds) instead of using
                  refinement.maxCopilotRounds alone. refinement.maxCopilotRounds:
                  0 still disables Copilot rounds even with --lightweight.
Output (stdout, JSON):
  { "ok": true, "snapshot": {..., "copilotReviewRoundCount": N}, "state": "...", "allowedTransitions": [...], "nextAction": "...",
    "autoRerequestEligible": true|false, "sameHeadCleanConverged": true|false,
    "copilotUnavailableReason": "request_not_observable"|null,
    "loopDisposition": "...", "terminal": true|false }
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, gh failure, or indeterminate state
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = buildParseError(USAGE);
export function parseDetectCliArgs(argv) {
  const options = {
    help: false,
    inputPath: undefined,
    repo: undefined,
    pr: undefined,
    lightweight: false,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      input: { type: "string" },
      repo: { type: "string" },
      pr: { type: "string" },
      lightweight: { type: "boolean" },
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
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "input") {
      options.inputPath = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "lightweight") {
      options.lightweight = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.inputPath !== undefined) {
    if (options.repo !== undefined || options.pr !== undefined) {
      throw parseError("Choose exactly one input source: --input <path> or --repo/--pr auto-detect");
    }
    return options;
  }
  const hasRepo = options.repo !== undefined;
  const hasPr = options.pr !== undefined;
  if (hasRepo || hasPr) {
    if (!hasRepo || !hasPr) {
      throw parseError("Auto-detect mode requires both --repo <owner/name> and --pr <number>");
    }
    try {
      parseRepoSlug(options.repo);
    } catch (error) {
      throw parseError(error instanceof Error ? error.message : String(error));
    }
  } else {
    throw parseError("Provide either --input <path> or --repo <owner/name> --pr <number>");
  }
  return options;
}
export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    ghCommand = "gh",
    runChild = defaultRunChild,
    repoRoot = resolveRepoRoot(process.cwd()),
  } = {},
) {
  const options = parseDetectCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  // Load config first so a GitHub read failure cannot mask config_load_failed.
  const config = await loadDevLoopConfigStrict({ repoRoot });
  let snapshot;
  let interpretationInput;
  if (options.inputPath !== undefined) {
    const text = await readFile(options.inputPath, "utf8");
    interpretationInput = parseJsonText(text);
    snapshot = normalizeSnapshot(interpretationInput);
  } else {
    snapshot = await autoDetectSnapshot(
      {
        repo: options.repo,
        pr: options.pr,
      },
      { env, ghCommand, runChild, cwd: repoRoot },
    );
    interpretationInput = snapshot;
  }
  let interpretation;
  const refinementConfig = resolveRefinement(config.config);
  if (options.lightweight) {
    // Compose (not replace) the round cap for light-dispatched PRs:
    // min(lightMode.maxCopilotRounds ?? 1, refinement.maxCopilotRounds), so
    // maxCopilotRounds: 0 still disables Copilot rounds everywhere.
    refinementConfig.maxCopilotRounds = resolveEffectiveCopilotRoundCap(
      config.config,
      { lightweight: true },
    );
  }
  interpretation = interpretLoopState(interpretationInput, refinementConfig);
  const interpretationSummary = summarizeLoopInterpretation(interpretation);
  process.exitCode = emitResult({
    ok: true,
    snapshot,
    state: interpretation.state,
    allowedTransitions: interpretation.allowedTransitions,
    nextAction: interpretation.nextAction,
    autoRerequestEligible: interpretation.autoRerequestEligible,
    sameHeadCleanConverged: interpretation.sameHeadCleanConverged,
    copilotUnavailableReason: interpretation.copilotUnavailableReason,
    loopDisposition: interpretationSummary.loopDisposition,
    terminal: interpretationSummary.terminal,
  }, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseDetectCliArgs(process.argv.slice(2)).help);
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
