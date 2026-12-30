#!/usr/bin/env node
/**
 * path-exists.mjs — the probe for a local file wait: `loop wait-until ... -- dev-loops-run
 * --repo-root <checkout> scripts/loop/path-exists.mjs --path <file>`. It reads no content and writes nothing.
 */
import { existsSync } from "node:fs";
import { isDirectCliRun } from "../_core-helpers.mts";
import { runCommandCli } from "../lib/jq-output.mts";

const USAGE = `Usage: path-exists.mjs --path <path>
Exit 0 when <path> exists, 1 when it does not or when the arguments are invalid. Writes no file.`;

function parse(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const path = argv.length === 2 && argv[0] === "--path" ? argv[1] : "";
  if (path === "") throw new Error(USAGE);
  return { path };
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse,
  formatArgumentError: () => USAGE,
  operate: ({ path }) => existsSync(path),
  // The probe prints nothing; the exit code is its answer.
  render: () => "",
  exitCode: (exists) => (exists ? 0 : 1),
};

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
