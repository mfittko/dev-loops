#!/usr/bin/env node
import path from "node:path";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
import { readOperatorFocusFile } from "./_operator-focus.mts";

const USAGE = `Usage: check-operator-focus.mjs --operator-focus-file <path> [--jq <filter>] [--silent]

Read-only. Runs the operator focus reader (GATE-EXEC-OPERATOR-FOCUS) on the file the orchestrator wrote.
Exit 0 and print { "ok": true } when the file passes. Otherwise exit 1 and print { ok: false, error, recovery }
with the refusal. Every refusal goes to stdout. The act-list binding is checked later, by the fixer emitter.

${JQ_OUTPUT_USAGE}`;

const OPTIONS = {
  ...COMMAND_OPTIONS,
  help: { type: "boolean" as const, inline: "refuse" as const },
  silent: { type: "boolean" as const, short: "s", inline: "refuse" as const },
  "operator-focus-file": { type: "string" as const },
};

// Every refusal goes to stdout, so an argument error is a result and not a throw.
function parse(argv) {
  try {
    return parseCommandArgs(argv, OPTIONS, null, { positionalLabel: null });
  } catch (error) {
    return { refusal: { ok: false, error: error.message, recovery: error.recovery ?? "run with --help for the usage" } };
  }
}

async function operate({ refusal, operatorFocusFile }) {
  if (refusal) return { ...refusal, raw: true };
  if (!operatorFocusFile) return { ok: false, error: "--operator-focus-file is required", recovery: "pass --operator-focus-file <path>", raw: true };
  try {
    await readOperatorFocusFile(path.resolve(operatorFocusFile));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message, recovery: "edit the focus file and run the check again" };
  }
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse,
  operate,
  // An argument refusal is printed as it is, without the output filters.
  render: ({ raw, ...body }) => (raw ? `${JSON.stringify(body)}\n` : undefined),
  exitCode: (result, _options, code) => (result.raw ? 1 : code),
  strictPaths: false,
};

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
