#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson } from "@dev-loops/core/github/gh";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const DEFAULT_TAIL_LINES = 200;

const USAGE = `Usage: fetch-ci-logs.mjs --repo <owner/name> --pr <number> [--failed-only] [--tail <n>]
Fetch the GitHub Actions CI run log tail for a PR's current head SHA. Thin wrapper
over \`gh run list\` + Actions API job logs, avoiding the CLI run-log cache.
Use this sanctioned wrapper for CI diagnosis (#993). Complements
probe-ci-status.mjs, which reports failed-check NAMES; this returns the LOG tail.
(Siblings: list-issues.mjs, comment-issue.mjs.)
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --pr <number>                 Pull request number
Optional:
  --failed-only                 Only include runs whose conclusion is failure
                                (default: all Actions runs for the head SHA)
  --tail <n>                    Lines of log tail to return per run (default 200)
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "pr": 17, "headSha": "abc123",
    "runs": [{ "runId": 42, "name": "ci", "conclusion": "failure", "logTail": "..." }] }
Notes:
  Actions-only (gh run is GitHub Actions). CircleCI / external commit-status logs
  are NOT covered — use the provider's UI for those (probe-ci-status names the check).
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter, or a --jq path that matches no field`.trim();
const parseError = (message) => buildParseError(USAGE)(message);

const OPTIONS = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  "failed-only": { type: "boolean", inline: "ignore" },
  tail: { type: "string", integer: 1 },
};

export function parseFetchCiLogsCliArgs(argv) {
  const options = { help: false, failedOnly: false, tail: DEFAULT_TAIL_LINES, ...parseCommandArgs(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u }) };
  if (options.help) return options;
  options.repo = options.repo?.trim();
  if (options.pr !== undefined) options.pr = parsePrNumber(options.pr, parseError);
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("Fetching CI logs requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

function tailLines(text, n) {
  const lines = String(text).replace(/\r?\n$/u, "").split(/\r?\n/u);
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

export async function fetchCiLogs(options, { env = process.env, ghCommand = "gh", run = runChild } = {}) {
  // 1. Resolve the PR's current head SHA — logs must be scoped to the head being
  //    evaluated, not a stale push.
  const pr = await ghJson(
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "headRefOid"],
    { env, ghCommand, runChild: run, label: "gh pr view" },
  );
  const headSha = typeof pr.headRefOid === "string" ? pr.headRefOid.trim() : "";
  if (headSha.length === 0) {
    throw new Error("gh pr view did not return headRefOid");
  }

  // 2. List Actions runs for that exact commit.
  const runs = await ghJson(
    ["run", "list", "--repo", options.repo, "--commit", headSha, "--json", "databaseId,name,conclusion,status"],
    { env, ghCommand, runChild: run, label: "gh run list" },
  );
  if (!Array.isArray(runs)) {
    throw new Error("gh run list did not return a JSON array");
  }
  const selected = options.failedOnly
    ? runs.filter((r) => String(r?.conclusion).toLowerCase() === "failure")
    : runs;

  // 3. Per-job plain text avoids gh run view's home-directory zip cache.
  const out = [];
  for (const r of selected) {
    const runId = Number.isInteger(r?.databaseId) ? r.databaseId : null;
    if (runId === null) continue;
    const conclusion = typeof r?.conclusion === "string" ? r.conclusion.toLowerCase() : null;
    const logs = [];
    const unavailable = [];
    try {
      const pages = await ghJson(
        ["api", `repos/${options.repo}/actions/runs/${runId}/jobs?per_page=100`, "--paginate", "--slurp"],
        { env, ghCommand, runChild: run, label: "gh api jobs" },
      );
      for (const job of pages.flatMap((page) => page.jobs)) {
        if (conclusion === "failure" && job.conclusion !== "failure") continue;
        const result = await run(ghCommand, ["api", `repos/${options.repo}/actions/jobs/${job.id}/logs`, "--allow-escape-sequences"], env);
        if (result.code === 0) logs.push(result.stdout.replace(/\r?\n$/u, ""));
        else unavailable.push(`<log unavailable: ${result.stderr.trim() || `exit ${result.code}`}>`);
      }
    } catch (error) {
      unavailable.push(`<log unavailable: ${error.message}>`);
    }
    const logTail = [tailLines(logs.join("\n"), options.tail), ...unavailable].filter(Boolean).join("\n");
    out.push({
      runId,
      name: typeof r?.name === "string" ? r.name : null,
      conclusion,
      logTail,
    });
  }
  return { ok: true, repo: options.repo, pr: options.pr, headSha, runs: out };
}

const SHELL = { parse: parseFetchCiLogsCliArgs, operate: fetchCiLogs, usage: `${USAGE}\n` };

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
