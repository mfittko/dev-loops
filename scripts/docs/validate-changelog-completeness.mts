#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mts";
import { main } from "../lib/changelog-completeness.mts";
import { formatCliError } from "../lib/format-cli-error.mts";
import { runCommandCli } from "../lib/jq-output.mts";
import { REPORT_SHELL } from "../lib/report-shell.mts";

const USAGE = `Usage: validate-changelog-completeness.mjs
Check that a notable change of this branch has a changelog entry; exit 1 when it has none.`;

async function operate(_options, { env }) {
  let text = "";
  const errors = [];
  const code = await main({
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
    env,
    log: { log: (line) => { text += `${line}\n`; }, error: (line) => { errors.push(line); } },
  });
  // A failed check is a report on stderr, with exit code 1.
  if (code !== 0) throw Object.assign(new Error(errors.join("\n")), { report: true });
  return { code, text };
}

const SHELL = {
  ...REPORT_SHELL,
  usage: `${USAGE}\n`,
  operate,
  formatError: (error) => (error.report ? error.message : formatCliError(error)),
};

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
