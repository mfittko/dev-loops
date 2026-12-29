#!/usr/bin/env node
/**
 * The one list of docs validators (`test:docs` in package.json calls it).
 * Each validator writes its report to `out` and returns an exit code.
 */
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mts";
import { main as changelogMain } from "../lib/changelog-completeness.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions, type Sink } from "../lib/jq-output.mts";
import { REPORT_SHELL, type Report } from "../lib/report-shell.mts";
import type { createGitClient } from "./_doc-git-client.mts";
import { run as decisionRecordsRun } from "./validate-decision-records.mts";
import { run as commandCatalogRun } from "./generate-command-catalog.mts";
import { run as linksRun } from "./validate-links.mts";
import { run as ruleOwnershipRun } from "./validate-rule-ownership.mts";

type GitClient = ReturnType<typeof createGitClient>;

interface Validator {
  id: string;
  run: (input: { root: string; out: Sink; git?: GitClient }) => number | Promise<number>;
}

export const DOCS_VALIDATORS: readonly Validator[] = Object.freeze<Validator[]>([
  { id: "links", run: ({ root, out }) => linksRun({ root, out, err: out }) },
  { id: "rule-ownership", run: ({ root, out }) => ruleOwnershipRun({ root, out }) },
  { id: "decision-records", run: ({ root, out, git }) => decisionRecordsRun({ root, out, ...(git ? { git } : {}) }) },
  { id: "command-catalog", run: ({ root, out }) => commandCatalogRun({ root, out, check: true }) },
  {
    id: "changelog",
    run: ({ root, out }) => changelogMain({ root, log: { log: (...args: unknown[]) => { out.write(`${args.join(" ")}\n`); }, error: (...args: unknown[]) => { out.write(`${args.join(" ")}\n`); } } }),
  },
]);

/**
 * Run the validators named in `ids` (default: all, in list order).
 * @returns {Promise<Array<{ id: string, code: number, output: string, crashed: boolean }>>} `crashed`: the validator threw instead of returning a code
 */
export async function runDocsValidators({ root, ids = DOCS_VALIDATORS.map((v) => v.id), out, git }: { root: string; ids?: string[]; out?: Sink; git?: GitClient }) {
  const results: { id: string; code: number; output: string; crashed: boolean }[] = [];
  for (const validator of DOCS_VALIDATORS.filter((v) => ids.includes(v.id))) {
    let output = "";
    const sink: Sink = { write: (text) => { output += text; } };
    let code: number, crashed = false;
    try { code = await validator.run({ root, out: sink, git }); } catch (error: any) { output += `${error.message}\n`; code = 1; crashed = true; }
    out?.write(output);
    results.push({ id: validator.id, code, output, crashed });
  }
  return results;
}

const SHELL: CommandShell<OutputOptions, Report> = {
  ...REPORT_SHELL,
  usage: "Usage: node scripts/docs/docs-validators.mts\nRun every docs validator; exit 1 when one fails.\n",
  operate: async () => {
    const results = await runDocsValidators({ root: fileURLToPath(new URL("../../", import.meta.url)) });
    return { code: results.some((r) => r.code !== 0) ? 1 : 0, text: results.map((r) => r.output).join("") };
  },
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
