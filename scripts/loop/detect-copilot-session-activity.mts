#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
const USAGE = `Usage: detect-copilot-session-activity.mjs --repo <owner/name> --branch <name> [--limit <number>]
Detect Copilot GitHub Actions session activity on a branch.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --branch <name>       Branch to inspect workflow runs on
Optional:
  --limit <number>      Number of recent runs to inspect (default: 20)
Activity values:
  active      Matching Copilot workflow run is currently in progress
  concluded   Most recent matching Copilot workflow run completed, or the latest
              matching run is approval-gated in "action_required" and should be
              treated as a non-blocking observational signal
  idle        No matching Copilot workflow run found on this branch
Success output (stdout, JSON):
  {
    "ok": true,
    "activity": "active"|"concluded"|"idle",
    "runId": 123456|null,
    "runName": "..."|null,
    "runStatus": "queued"|"in_progress"|"pending"|"requested"|"waiting"|"action_required"|"completed"|null,
    "runConclusion": string|null,
    "runCreatedAt": "..."|null,
    "branch": "...",
    "confidence": "high"
  }
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}`.trim();
const DEFAULT_LIMIT = 20;
const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "pending", "requested", "waiting"]);
const COPILOT_RUN_NAME_PATTERNS = Object.freeze([
  /^copilot coding for issue\b/i,
  /^addressing comment on pr\b/i,
  /^addressing review on pr\b/i,
]);
interface Options extends OutputOptions {
  repo?: string;
  branch?: string;
  limit?: number | string;
}

/** The branch that the parser requires, and the number of runs to read. */
interface Target {
  repo: string;
  branch: string;
  limit?: number;
}

/** The environment and process seams of one read. */
interface Seams {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
}

/** A Copilot run of the branch, newest first by `createdAtMs`. */
interface Run {
  runId: number | null;
  runName: string;
  runStatus: string | null;
  runConclusion: string | null;
  runCreatedAt: string | null;
  createdAtMs: number;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, branch: { type: "string" }, limit: { type: "string" } };
export function parseDetectCopilotSessionActivityCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  options.repo = options.repo?.trim();
  options.branch = options.branch?.trim();
  options.limit = options.limit === undefined ? DEFAULT_LIMIT : parsePositiveInteger(String(options.limit), "--limit", parseError);
  if (options.repo === undefined || options.branch === undefined || options.branch.length === 0) {
    throw parseError("detect-copilot-session-activity requires both --repo <owner/name> and --branch <name>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
function isCopilotRunName(name: unknown) {
  if (typeof name !== "string") {
    return false;
  }
  return COPILOT_RUN_NAME_PATTERNS.some((pattern) => pattern.test(name.trim()));
}
function normalizeRun(input: unknown): Run | null {
  if (!input || typeof input !== "object") {
    return null;
  }
  // cast: every field is checked before use.
  const raw = input as Record<string, unknown>;
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!isCopilotRunName(name)) {
    return null;
  }
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : null;
  const createdAtMs = createdAt ? Date.parse(createdAt) : Number.NaN;
  return {
    runId: Number.isInteger(raw.databaseId) ? raw.databaseId as number : null,
    runName: name,
    runStatus: typeof raw.status === "string" ? raw.status : null,
    runConclusion: typeof raw.conclusion === "string" && raw.conclusion.length > 0 ? raw.conclusion : null,
    runCreatedAt: createdAt,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : Number.NEGATIVE_INFINITY,
  };
}
function compareRunsNewestFirst(left: Run, right: Run) {
  if (left.createdAtMs !== right.createdAtMs) {
    return right.createdAtMs - left.createdAtMs;
  }
  return (right.runId ?? Number.NEGATIVE_INFINITY) - (left.runId ?? Number.NEGATIVE_INFINITY);
}
function toActivityPayload(activity: "active" | "concluded" | "idle", branch: string, run: Run | null = null) {
  return {
    ok: true,
    activity,
    runId: run?.runId ?? null,
    runName: run?.runName ?? null,
    runStatus: run?.runStatus ?? null,
    runConclusion: run?.runConclusion ?? null,
    runCreatedAt: run?.runCreatedAt ?? null,
    branch,
    confidence: "high",
  };
}
function isApprovalGatedActionRequired(run: Run) {
  const status = String(run?.runStatus ?? "").trim().toLowerCase();
  const conclusion = String(run?.runConclusion ?? "").trim().toLowerCase();
  return status === "action_required" || conclusion === "action_required";
}
export async function detectCopilotSessionActivity(
  { repo, branch, limit = DEFAULT_LIMIT }: Target,
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: Seams = {},
) {
  const result = await runChild(
    ghCommand,
    [
      "run",
      "list",
      "--repo",
      repo,
      "--branch",
      branch,
      "--limit",
      String(limit),
      "--json",
      "databaseId,name,status,conclusion,createdAt",
    ],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh command failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout);
  const runs = (Array.isArray(payload) ? payload : [])
    .map(normalizeRun)
    .filter((run): run is Run => run !== null)
    .sort(compareRunsNewestFirst);
  if (runs.length > 0) {
    const latest = runs[0];
    const latestStatus = String(latest.runStatus ?? "").toLowerCase();
    if (isApprovalGatedActionRequired(latest)) {
      return toActivityPayload("concluded", branch, latest);
    }
    if (ACTIVE_RUN_STATUSES.has(latestStatus)) {
      return toActivityPayload("active", branch, latest);
    }
    return toActivityPayload("concluded", branch, latest);
  }
  return toActivityPayload("idle", branch);
}
const SHELL: CommandShell<Options, unknown, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseDetectCopilotSessionActivityCliArgs,
  // cast: the parser refuses a call without a repository and a branch.
  operate: (options, { env, ghCommand, runChild }) => detectCopilotSessionActivity(options as Target, { env, ghCommand, runChild }),
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
