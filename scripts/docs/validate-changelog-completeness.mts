#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mts";
import { main } from "../lib/changelog-completeness.mts";
import { formatCliError } from "../lib/format-cli-error.mts";
import { runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { REPORT_SHELL, type Report } from "../lib/report-shell.mts";

const USAGE = `Usage: validate-changelog-completeness.mjs
Check that a notable change of this branch has a changelog entry; exit 1 when it has none.`;

async function operate(_options: OutputOptions, { env }: CommandContext): Promise<Report> {
  let text = "";
  const errors: string[] = [];
  const code = await main({
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
    env,
    log: { log: (line: string) => { text += `${line}\n`; }, error: (line: string) => { errors.push(line); } },
  });
  // A failed check is a report on stderr, with exit code 1.
  if (code !== 0) throw Object.assign(new Error(errors.join("\n")), { report: true });
  return { code, text };
}

const SHELL: CommandShell<OutputOptions, Report> = {
  ...REPORT_SHELL,
  usage: `${USAGE}\n`,
  operate,
  // Only the failed check sets `report`; its message is the report.
  formatError: (error) => ((error as { report?: boolean }).report ? (error as Error).message : formatCliError(error)),
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
