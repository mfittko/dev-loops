#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { summarizeGhCallLog } from "@dev-loops/core/github/gh-call-log";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";

const USAGE = `Usage:
  dev-loops loop gh-calls [--log <path>]
Read-only summary of the shared gh call log: calls per script, per PR and per
minute, the GraphQL share and the rate-limit refusals. Prints JSON.
Optional:
  --log <path>  Log file; a relative path resolves against the current directory
                (default: <main checkout>/tmp/gh-calls.jsonl)
  --help, -h    Show this help
Environment:
  DEVLOOPS_GH_CALL_LOG  Absolute path that replaces the default log file for the
                recorders; a blank or relative value is ignored. The --log flag
                takes precedence over it when this command reads the log.

${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success
  1  Argument error or runtime failure`.trim();

const parseError = buildParseError(USAGE);

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: { help: { type: "boolean", short: "h" }, log: { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS }, allowPositionals: false }));
  } catch (err) {
    throw parseError(err instanceof Error ? err.message : String(err));
  }
  if (values.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  if (values.log !== undefined && values.log.trim() === "") throw parseError("--log requires a non-empty path");
  const logPath = values.log === undefined ? undefined : path.resolve(values.log.trim());
  process.exitCode = emitResult({ ok: true, ...summarizeGhCallLog(logPath) }, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
