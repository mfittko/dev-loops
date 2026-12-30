#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import {
  interpretTrackerPrState,
  normalizeTrackerPrSnapshot,
} from "@dev-loops/core/loop/tracker-pr-state";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
const USAGE = `Usage:
  detect-tracker-pr-state.mjs --input <path>
Interpret a pre-built tracker-PR snapshot JSON and emit the current lifecycle
state, allowed transitions, recommended next action, and canonical reverse-sync
action.
Required:
  --input <path>   Path to a JSON file containing the tracker-PR snapshot.
Snapshot schema (all fields optional; unknown fields are ignored):
  trackerItemExists  boolean     Whether a tracker work item was found
  trackerItemId      string|null Opaque tracker item ID (e.g. "PROJ-123") when present
  prExists           boolean     Whether a GitHub PR exists for this item
  prNumber           number|null PR number if known; prNumber with prExists=false is contradictory
  prDraft            boolean     Whether the PR is in draft state
  prMerged           boolean     Whether the PR has been merged
  prClosed           boolean     Whether the PR is closed on GitHub (merged PRs are also closed)
  prHeadSha          string|null Current PR head SHA
  draftGateCommentVisible boolean Whether the draft-gate comment is visible on the PR thread
  draftGateCommentHeadSha string|null Head SHA encoded in the draft-gate comment
  draftGateCommentVerdict string|null Draft-gate verdict: clean|findings_present|blocked
This snapshot intentionally excludes tracker-native workflow readiness/blocking
state. Callers must combine tracker-owned workflow state separately when
interpreting whether opening a PR is appropriate.
Unlike the Copilot/reviewer loop snapshots, this tracker contract uses prClosed
for the raw GitHub closed state. Merged PRs therefore set both prMerged=true
and prClosed=true, while pr_closed_unmerged is derived from
prClosed && !prMerged.
Output (stdout, JSON):
  {
    "ok": true,
    "snapshot": { ... },
    "state": "...",
    "allowedTransitions": [...],
    "nextAction": "...",
    "reverseSyncAction": "..."
  }
Error output (stderr, JSON):
  Argument/usage errors: { "ok": false, "error": "...", "usage": "..." }
  Runtime failures:      { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or runtime failure
  2  Invalid --jq filter`.trim();
interface Options extends OutputOptions {
  inputPath?: string;
}
const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, input: { type: "string" } };
export function parseDetectTrackerPrCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const { input, ...options } = parseCommandArgs<OutputOptions & { input?: string }>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (input === undefined) {
    throw parseError("--input <path> is required");
  }
  return { ...options, inputPath: input };
}
async function operate({ inputPath }: Options) {
  // cast: the parser refuses a call without --input.
  const text = await readFile(path.resolve(inputPath as string), "utf8");
  const raw = parseJsonText(text);
  const snapshot = normalizeTrackerPrSnapshot(raw);
  const { state, allowedTransitions, nextAction, reverseSyncAction } = interpretTrackerPrState(snapshot);
  return { ok: true, snapshot, state, allowedTransitions, nextAction, reverseSyncAction };
}
const SHELL: CommandShell<Options, unknown> = {
  usage: `${USAGE}\n`,
  parse: parseDetectTrackerPrCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
