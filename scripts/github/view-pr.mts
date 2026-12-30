#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import "../_cli-primitives.mts"; // loads config/gh-settings for the gh throttle
import { viewPr } from "@dev-loops/core/github/pr-reads";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandShell } from "../lib/jq-output.mts";
import { parseViewCliArgs } from "./view-issue.mts";

// Default PR facts a follow-up run reads: the fields loop info surfaces plus the
// head SHA. Callers needing a different set pass --json <fields> (a comma list,
// same vocabulary as `gh pr view --json`).
const DEFAULT_FIELDS =
  "number,title,body,state,isDraft,headRefName,baseRefName,headRefOid,author,mergedAt,mergeable,mergeStateStatus,url";

const USAGE = `Usage: view-pr.mjs --repo <owner/name> --pr <number> [--json <fields>]
Read PR facts (branch/state/mergeStateStatus/head SHA/etc.) under the field names
of \`gh pr view --json\` — use this instead of an agent-level raw \`gh pr view\` so the
loop's internal-tooling record stays clean (siblings: list-issues.mjs,
comment-issue.mjs, fetch-ci-logs.mjs; #1057). For composite loop routing/CI facts
prefer \`dev-loops loop info --pr\`; this is the thin field-read counterpart.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --pr <number>                 Pull request number
Optional:
  --json <fields>               Comma-separated gh pr view field list
                                (default: ${DEFAULT_FIELDS})
                                files, commits and other fields without a gh-wire reader are read by gh
Output (stdout, JSON):
  { "ok": true, "pr": { <requested fields> } }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
--jq resolves against the requested fields (.body and .pr.body both work; the requested fields are also addressable at the top level); a path matching no field exits 2 listing the real paths.
Exit codes:
  0  Success
  1  Argument error or GitHub failure
  2  Invalid --jq filter, or a --jq path that matches no field`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

type ViewPrOptions = Parameters<typeof viewPr>[0] & { help: boolean; jq?: string; silent: boolean };

export function parseViewPrCliArgs(argv: string[]) {
  // Unchecked cast: parseViewCliArgs is untyped; the noun "pr" sets the `pr` key.
  return parseViewCliArgs(argv, "pr", DEFAULT_FIELDS, parseError) as unknown as ViewPrOptions;
}

export { viewPr };

// Unchecked cast: the context types `run` as unknown; a caller injects a runChild-shaped `run`.
const SHELL = { parse: parseViewPrCliArgs, operate: viewPr as CommandShell<ViewPrOptions, Awaited<ReturnType<typeof viewPr>>>["operate"], usage: `${USAGE}\n`, jqRootKey: "pr" };

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
