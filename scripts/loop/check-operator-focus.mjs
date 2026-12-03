#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { readOperatorFocusFile } from "./_operator-focus.mjs";

const USAGE = `Usage: check-operator-focus.mjs --operator-focus-file <path> [--jq <filter>] [--silent]

Read-only. Runs the operator focus reader (GATE-EXEC-OPERATOR-FOCUS) on the file the orchestrator wrote.
Exit 0 and print { "ok": true } when the file passes. Otherwise exit 1 and print { ok: false, error, recovery }
with the refusal. Every refusal goes to stdout. The act-list binding is checked later, by the fixer emitter.

${JQ_OUTPUT_USAGE}`;

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const args = {};
  try {
    const { tokens } = parseArgs({ args: argv, options: { "operator-focus-file": { type: "string" }, help: { type: "boolean" }, ...JQ_OUTPUT_PARSE_OPTIONS }, strict: true, tokens: true });
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (token.name === "operator-focus-file") args.file = token.value;
      else if (token.name === "help") args.help = true;
      else matchJqOutputToken(token, args);
    }
  } catch (error) {
    stdout.write(`${JSON.stringify({ ok: false, error: error.message, recovery: "run with --help for the usage" })}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  if (!args.file) {
    stdout.write(`${JSON.stringify({ ok: false, error: "--operator-focus-file is required", recovery: "pass --operator-focus-file <path>" })}\n`);
    process.exitCode = 1;
    return;
  }
  let result;
  try {
    await readOperatorFocusFile(path.resolve(args.file));
    result = { ok: true };
  } catch (error) {
    result = { ok: false, error: error.message, recovery: "edit the focus file and run the check again" };
  }
  process.exitCode = emitResult(result, { jq: args.jq, fields: args.fields, silent: args.silent, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) await main();
