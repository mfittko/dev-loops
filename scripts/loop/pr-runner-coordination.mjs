#!/usr/bin/env node
import process from "node:process";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePrNumber, requireTokenValue } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ensureLaneRunContext, publishPiLaneRunContext, resolveRunContextRoot, resolveRunId as resolveEnvRunId, resolveRuntimeHarness, runContextEnv, runContextPath, RUN_ID_MARKERS } from "@dev-loops/core/loop/run-context";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import {
  assertRunnerOwnership,
  buildConflict,
  checkPiLaneReplacement,
  claimRunnerOwnership,
  handoffRunnerOwnership,
  loadRunnerCoordinationState,
  pinObservedClaim,
  releaseRunnerOwnership,
} from "./_pr-runner-coordination.mjs";
import { describeRunnerLiveness, resolveStaleRunnerMaxAgeMs } from "./_stale-runner-detection.mjs";
const USAGE = `Usage:
  pr-runner-coordination.mjs status --repo <owner/name> --pr <number>
  pr-runner-coordination.mjs claim --repo <owner/name> --pr <number> [--run-id <id>]
  pr-runner-coordination.mjs takeover --repo <owner/name> --pr <number> [--run-id <id>]
  pr-runner-coordination.mjs assert --repo <owner/name> --pr <number> [--run-id <id>] [--require-existing]
  pr-runner-coordination.mjs release --repo <owner/name> --pr <number> [--run-id <id>]
  pr-runner-coordination.mjs handoff --repo <owner/name> --pr <number> [--run-id <id>]
Durable one-runner-per-PR coordination helper.
Without --run-id, claim/takeover and assert/release use the runtime identity.
On Pi, ${RUN_ID_MARKERS.join(" and ")} win first. In a linked worktree, claim/takeover then use the
claimant's Pi session identity before the lane file. An implicit claim/takeover without a carrier
reuses a verified matching file or publishes the claimant's id under the PR lock. It refuses to
replace a lane id still used by a live owner of another PR. Outside a linked worktree, an implicit
claimant needs a carrier or native async identity, just like ordinary writers.
Assert/release use the linked worktree's .pi/dev-loop-run-context.json before native Pi synthesis
(the file is never read in the main checkout).
The routed form is \`dev-loops loop runner-coordination <command> ...\`.
status reports stale (true|false) and staleReason for the active owner.
takeover refuses a live (non-stale) foreign owner.
handoff uses the verified runtime identity or the lane's run id when one exists (a
mismatching --run-id is ownership_lost). Without one, --run-id <the id used at claim> is the identity and
releases the claim only when it equals the active owner.
Output:
  stdout: { "ok": true, ... }
  stderr: { "ok": false, "error": "...", ... }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success / clean stop-compatible result
  1  Argument error or coordination conflict`.trim();
const parseError = buildParseError(USAGE);
function parseCliArgs(argv) {
  const args = [...argv];
  const options = {
    help: false,
    command: null,
    repo: undefined,
    pr: undefined,
    runId: undefined,
    requireExisting: false,
    jq: undefined,
    silent: false,
  };
  const command = args.shift();
  if (command === undefined || command === "--help" || command === "-h") {
    options.help = true;
    return options;
  }
  options.command = command;
  const { tokens } = parseArgs({
    args,
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "run-id": { type: "string" },
      "require-existing": { type: "boolean" },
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
    if (token.name === "run-id") {
      options.runId = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "require-existing") {
      options.requireExisting = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const validCommands = new Set(["status", "claim", "takeover", "assert", "release", "handoff"]);
  if (!validCommands.has(options.command)) {
    throw parseError(`Unknown subcommand: ${options.command}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("pr-runner-coordination requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
export async function runPrRunnerCoordination(options, { env = process.env, cwd = process.cwd() } = {}) {
  if (options.command === "status") {
    const { filePath, state } = await loadRunnerCoordinationState({ repo: options.repo, pr: options.pr, cwd });
    const { stale, staleReason } = describeRunnerLiveness(state, { maxAgeMs: resolveStaleRunnerMaxAgeMs({}, env) });
    return {
      ok: true,
      command: "status",
      repo: options.repo.trim().toLowerCase(),
      pr: options.pr,
      filePath,
      state,
      stale,
      staleReason,
    };
  }
  if (options.command === "handoff") {
    return handoffRunnerOwnership({ repo: options.repo, pr: options.pr, runId: options.runId, env, cwd });
  }
  const claimant = options.command === "claim" || options.command === "takeover";
  const explicit = typeof options.runId === "string" ? options.runId.trim() : "";
  const piClaimantId = claimant && !explicit && resolveRuntimeHarness(env) === "pi"
    && !RUN_ID_MARKERS.some((marker) => env[marker]?.trim?.())
    ? resolveEnvRunId(env, { claimant: true }) : null;
  const root = piClaimantId === null ? null : resolveRunContextRoot(cwd);
  const runId = root !== null ? piClaimantId : (explicit || resolveEnvRunId(env, { cwd }));
  const maxAgeMs = resolveStaleRunnerMaxAgeMs({}, env);
  const publish = root === null ? null : () => {
    // Under the PR lock, the shared publisher reuses only a verified matching
    // file. The claimant's native session fallback cannot stand in for that file.
    const prepared = ensureLaneRunContext({
      env: { ...env, ...runContextEnv(runId) }, cwd, deferPiWrite: true, expectedStatePath: runContextPath(root),
    });
    const conflict = checkPiLaneReplacement({ ...options, prepared, cwd, env });
    if (conflict !== null) return conflict;
    publishPiLaneRunContext(prepared, { env, cwd });
    return null;
  };
  if (options.command === "claim") {
    return claimRunnerOwnership({ repo: options.repo, pr: options.pr, runId, mode: "claim", cwd, maxAgeMs, publish });
  }
  if (options.command === "takeover") {
    // A missing run id is refused before the liveness pre-check, so the error does not depend on owner state.
    if (!runId) {
      return claimRunnerOwnership({ repo: options.repo, pr: options.pr, runId, mode: "takeover", cwd });
    }
    // Refuse a live non-stale foreign owner before any write (no history entry).
    const { state, filePath } = await loadRunnerCoordinationState({ repo: options.repo, pr: options.pr, cwd });
    const active = state?.activeRun;
    const { stale, staleReason } = describeRunnerLiveness(state, { maxAgeMs });
    if (active && active.runId !== runId && !stale) {
      return buildConflict({
        error: "active_run_exists",
        repo: state.target.repo,
        pr: state.target.pr,
        runId,
        activeRun: active,
        filePath,
        exitSignals: state.exitSignals,
        message: `Takeover refused: ${staleReason}. Wait for it or ask the operator.`,
      });
    }
    // No owner at the pre-read: claim mode refuses an owner that appears before the locked write.
    if (!active) {
      return claimRunnerOwnership({ repo: options.repo, pr: options.pr, runId, mode: "claim", cwd, maxAgeMs, publish });
    }
    // The observed owner (foreign or own) is pinned (run id and generation; a missing timestamp pins as null)
    // so a heartbeat or a new claim before the locked write is not displaced.
    return claimRunnerOwnership({
      repo: options.repo,
      pr: options.pr,
      runId,
      mode: "takeover",
      cwd,
      maxAgeMs,
      publish,
      ...pinObservedClaim(active),
    });
  }
  if (options.command === "assert") {
    return assertRunnerOwnership({
      repo: options.repo,
      pr: options.pr,
      runId,
      requireExisting: options.requireExisting,
      cwd,
      maxAgeMs,
    });
  }
  if (options.command === "release") {
    return releaseRunnerOwnership({ repo: options.repo, pr: options.pr, runId, cwd });
  }
  throw new Error(`Unhandled runner coordination command: ${options.command}`);
}
async function main() {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return;
    }
    const result = await runPrRunnerCoordination(options, { env: process.env });
    if (!result.ok) {
      // Preserve the established stderr-on-failure contract when not filtering.
      if (options.jq === undefined && !options.silent) {
        console.error(JSON.stringify(result));
        process.exitCode = 1;
        return;
      }
    }
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    const payload = formatCliError(error, { usage: USAGE });
    console.error(JSON.stringify(payload));
    process.exitCode = 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  await main();
}
