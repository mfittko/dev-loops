#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson } from "@dev-loops/core/github/gh";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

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
const parseError = (message: string) => buildParseError(USAGE)(message);

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  "failed-only": { type: "boolean", inline: "ignore" },
  tail: { type: "string", integer: 1 },
};

interface Options extends OutputOptions {
  repo: string;
  pr: number;
  failedOnly: boolean;
  tail: number;
}

interface Parsed extends OutputOptions {
  repo?: string;
  pr?: string;
  failedOnly?: boolean;
  tail?: number;
}

export function parseFetchCiLogsCliArgs(argv: readonly string[]): Options {
  const { repo, pr, ...rest } = parseCommandArgs<Parsed>(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u });
  const options: Options = { help: false, failedOnly: false, tail: DEFAULT_TAIL_LINES, ...rest, repo: repo?.trim() ?? "", pr: 0 };
  // The runner reads only `help` of a help call.
  if (options.help) return options;
  if (pr !== undefined) options.pr = parsePrNumber(pr, parseError);
  if (repo === undefined || pr === undefined) {
    throw parseError("Fetching CI logs requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

function tailLines(text: string, n: number) {
  const lines = String(text).replace(/\r?\n$/u, "").split(/\r?\n/u);
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

interface Run {
  databaseId?: unknown;
  name?: unknown;
  conclusion?: unknown;
}

export async function fetchCiLogs(
  options: Pick<Options, "repo" | "pr" | "failedOnly" | "tail">,
  { env = process.env, ghCommand = "gh", run = runChild }: { env?: NodeJS.ProcessEnv; ghCommand?: string; run?: typeof runChild } = {},
) {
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
  const listed: (Run | null)[] = runs;
  const selected = options.failedOnly
    ? listed.filter((r) => String(r?.conclusion).toLowerCase() === "failure")
    : listed;

  // 3. Per-job plain text avoids gh run view's home-directory zip cache.
  const out: { runId: number; name: string | null; conclusion: string | null; logTail: string }[] = [];
  for (const r of selected) {
    const runId = typeof r?.databaseId === "number" && Number.isInteger(r.databaseId) ? r.databaseId : null;
    if (runId === null) continue;
    const conclusion = typeof r?.conclusion === "string" ? r.conclusion.toLowerCase() : null;
    const logs: string[] = [];
    const unavailable: string[] = [];
    try {
      const pages = await ghJson(
        ["api", `repos/${options.repo}/actions/runs/${runId}/jobs?per_page=100`, "--paginate", "--slurp"],
        { env, ghCommand, runChild: run, label: "gh api jobs" },
      );
      const jobPages: { jobs: { id: number; conclusion?: string }[] }[] = pages;
      for (const job of jobPages.flatMap((page) => page.jobs)) {
        if (conclusion === "failure" && job.conclusion !== "failure") continue;
        const result = await run(ghCommand, ["api", `repos/${options.repo}/actions/jobs/${job.id}/logs`, "--allow-escape-sequences"], env);
        if (result.code === 0) logs.push(result.stdout.replace(/\r?\n$/u, ""));
        else unavailable.push(`<log unavailable: ${result.stderr.trim() || `exit ${result.code}`}>`);
      }
    } catch (error) {
      unavailable.push(`<log unavailable: ${error instanceof Error ? error.message : String(error)}>`);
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

interface Seams {
  run?: typeof runChild;
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof fetchCiLogs>>, Seams> = { parse: parseFetchCiLogsCliArgs, operate: fetchCiLogs, usage: `${USAGE}\n` };

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
