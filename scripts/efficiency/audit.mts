#!/usr/bin/env node
import { parseCommandArgs } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { ArgError, auditEfficiency } from "../lib/efficiency-audit.mts";
import { formatCliError } from "../lib/format-cli-error.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const USAGE = "Usage: audit.mjs --root <dir> --from <iso> --to <iso>\n"
  + "Offline token, tool-call, denial and cost totals per role and per PR over the subagent transcripts whose first record is in [from, to).\n"
  + "Claude Code layout: <root>/<session>/subagents/agent-*.jsonl. Pi layout: <root>/subagent-artifacts/<runId>_<agent>_transcript.jsonl.\n"
  + "Symlinked directories and files are not followed.\n"
  + "cost is the sum of the reported turn costs, or null when no turn reported one.\n"
  + "Output (stdout, JSON): { ok, roles: [{ role, agents, tokens, toolCalls, denials, cost }], prs: [{ pr: \"<n>\" | \"unattributed\", agents, tokens, toolCalls, denials, cost }] }\n\n"
  + JQ_OUTPUT_USAGE;

const OPTIONS = {
  ...COMMAND_OPTIONS,
  silent: { type: "boolean", short: "s", inline: "refuse" },
  root: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
};

const usageError = (error) => `${error.message}\n${USAGE}`;

const SHELL = {
  usage: `${USAGE}\n`,
  parse: (argv) => parseCommandArgs(argv, OPTIONS, null),
  operate: (options) => auditEfficiency(options),
  formatArgumentError: usageError,
  formatError: (error) => (error instanceof ArgError ? usageError(error) : formatCliError(error)),
  strictPaths: false,
};

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
