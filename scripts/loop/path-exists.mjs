#!/usr/bin/env node
/**
 * path-exists.mjs — the probe for a local file wait: `loop wait-until ... -- dev-loops-run
 * --repo-root <checkout> scripts/loop/path-exists.mjs --path <file>`. It reads no content and writes nothing.
 */
import { existsSync } from "node:fs";
import { isDirectCliRun } from "../_core-helpers.mjs";

const USAGE = `Usage: path-exists.mjs --path <path>
Exit 0 when <path> exists, 1 when it does not or when the arguments are invalid. Writes no file.`;

export function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const path = argv.length === 2 && argv[0] === "--path" ? argv[1] : "";
  if (path === "") {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = existsSync(path) ? 0 : 1;
}

if (isDirectCliRun(import.meta.url)) main();
