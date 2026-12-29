#!/usr/bin/env node
import { parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { inspectRun } from "./_inspect-run.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
const USAGE = `Usage: inspect-run.mjs --repo <owner/name> --pr <number>
Read-only run inspection for the Copilot PR outer-loop family.
Produces a single JSON snapshot describing the current state of one
explicitly targeted run without attaching to a live worker process or
rewriting any local artifacts.
Required:
  --repo <owner/name>                   Repository slug (e.g. owner/repo)
  --pr <number>                         Pull request number
Optional:
  --steering-state-file <path>          Path to a durable steering state JSON
                                        file (as written by steer-loop.mjs).
                                        When absent, steering is reported as
                                        unavailable (no_steering_locator).
Test / snapshot-mode flags:
  --copilot-input <path>                Pre-built copilot snapshot JSON
                                        (skips live copilot detection)
  --reviewer-input <path>               Pre-built reviewer snapshot JSON
                                        (skips live reviewer detection)
Output (stdout, JSON):
  Always-present fields:
    ok, schemaVersion, target, inspectedAt, activeStateFamily,
    outerState, outerAction, activeFamilyState, statusClass, needsAttention,
    sourceMode, trust, evidence, markers, loopIterations
  Best-effort fields:
    allowedTransitions (when authoritative outerState is available),
    layers (copilot, reviewer, steering drill-down)
statusClass values:
  active    Orchestrator needs to re-enter an inner loop
  waiting   Orchestrator is waiting on an external event
  blocked   Orchestrator is stopped and requires attention
  done      PR is merged or closed; loop complete
  unknown   Cannot determine state from available evidence
sourceMode values:
  live-detector-backed   All facts from live detectors (authoritative)
  checkpoint-only        Checkpoint drill-down only; top-level state stays unknown
  partial                Degraded mode. Mixed live + checkpoint fallback keeps top-level
                         state unknown; complete current-state input supplied by the
                         caller (including mixed live + input coverage) can still derive
                         a top-level state.
  unavailable            No usable evidence available
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  Runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or unexpected runtime failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
// `steer-loop` and the inspection tests import the run functions from the command.
export { inspectRun };
export { inspectRunLoopIterations } from "./_inspect-run.mts";
const parseError = buildParseError(USAGE);
export function parseInspectRunCliArgs(argv: string[]) {
  const options: {
    help: boolean;
    repo?: string;
    pr?: number;
    steeringStateFile?: string;
    copilotInputPath?: string;
    reviewerInputPath?: string;
    jq?: string;
    silent?: boolean;
    fields?: string;
  } = {
    help: false,
    repo: undefined,
    pr: undefined,
    steeringStateFile: undefined,
    copilotInputPath: undefined,
    reviewerInputPath: undefined,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "steering-state-file": { type: "string" },
      "copilot-input": { type: "string" },
      "reviewer-input": { type: "string" },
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
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "steering-state-file") {
      options.steeringStateFile = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "copilot-input") {
      options.copilotInputPath = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "reviewer-input") {
      options.reviewerInputPath = requireTokenValue(token, parseError);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.help) {
    if (options.repo === undefined || options.pr === undefined) {
      throw parseError("inspect-run requires both --repo <owner/name> and --pr <number>");
    }
    try {
      parseRepoSlug(options.repo);
    } catch (error) {
      throw parseError(error instanceof Error ? error.message : String(error));
    }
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
  } = {},
) {
  const options = parseInspectRunCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  // The parser requires both outside `--help`.
  const snapshot = await inspectRun({ ...options, repo: options.repo!, pr: options.pr! }, { env, ghCommand });
  process.exitCode = emitResult(snapshot, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseInspectRunCliArgs(process.argv.slice(2)).help);
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
