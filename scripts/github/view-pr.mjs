#!/usr/bin/env node
import { buildParseError, isDirectCliRun, parseJsonText } from "../_core-helpers.mjs";
import { runChild } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runReadCommandCli } from "../lib/jq-output.mjs";
import { parseViewCliArgs } from "./view-issue.mjs";

// Default PR facts a follow-up run reads: the fields loop info surfaces plus the
// head SHA. Callers needing a different set pass --json <fields> (a comma list,
// same vocabulary as `gh pr view --json`).
const DEFAULT_FIELDS =
  "number,title,body,state,isDraft,headRefName,baseRefName,headRefOid,author,mergedAt,mergeable,mergeStateStatus,url";

const USAGE = `Usage: view-pr.mjs --repo <owner/name> --pr <number> [--json <fields>]
Read PR facts (branch/state/mergeStateStatus/head SHA/etc.). Thin wrapper over
\`gh pr view --json …\` — use this instead of an agent-level raw \`gh pr view\` so the
loop's internal-tooling record stays clean (siblings: list-issues.mjs,
comment-issue.mjs, fetch-ci-logs.mjs; #1057). For composite loop routing/CI facts
prefer \`dev-loops loop info --pr\`; this is the thin field-read counterpart.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --pr <number>                 Pull request number
Optional:
  --json <fields>               Comma-separated gh pr view field list
                                (default: ${DEFAULT_FIELDS})
Output (stdout, JSON):
  { "ok": true, "pr": { <requested fields> } }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
--jq resolves against the requested fields (.body and .pr.body both work; the requested fields are also addressable at the top level); a path matching no field exits 2 listing the real paths.
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter, or a --jq path that matches no field`.trim();
const parseError = buildParseError(USAGE);

export function parseViewPrCliArgs(argv) {
  return parseViewCliArgs(argv, "pr", DEFAULT_FIELDS, parseError);
}

export async function viewPr(options, { env = process.env, ghCommand = "gh", run = runChild } = {}) {
  const result = await run(
    ghCommand,
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", options.ghFields ?? options.fields],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh pr view failed: ${detail}`);
  }
  const pr = parseJsonText(result.stdout, { label: "gh pr view" });
  if (pr === null || typeof pr !== "object" || Array.isArray(pr)) {
    throw new Error("gh pr view did not return a JSON object");
  }
  return { ok: true, pr };
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  return runReadCommandCli({ parse: parseViewPrCliArgs, operate: viewPr, usage: USAGE, jqRootKey: "pr" }, argv, io);
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
