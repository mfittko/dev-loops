#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import "../_cli-primitives.mts"; // loads config/gh-settings for the gh throttle
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { listIssues as coreListIssues } from "@dev-loops/core/github/issue-ops";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const STATES = ["open", "closed", "all"] as const;

const USAGE = `Usage: list-issues.mjs --repo <owner/name> [--state <open|closed|all>] [--label <l>] [--limit <n>]
List/filter repository issues, as \`gh issue list\` does — use this instead
of an agent-level raw \`gh issue list\` so the loop's internal-tooling record stays
clean (#993). The queue tool lists the project board, not arbitrary issue queries;
this fills that gap (siblings: comment-issue.mjs, fetch-ci-logs.mjs).
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
Optional:
  --state <open|closed|all>     Issue state filter (default open)
  --label <l>                   Filter by label (repeatable; a value can hold several labels
                                separated by commas; AND-combined)
  --limit <n>                   Return at most <n> issues (default 30)
Output (stdout, JSON):
  { "ok": true, "issues": [{ "number": 17, "title": "...", "state": "open", "labels": ["bug"] }, ...] }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
--jq path matching no field in the output exits 2 listing the real paths.
Exit codes:
  0  Success
  1  Argument error or GitHub failure
  2  Invalid --jq filter, or a --jq path that matches no field`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

type ListOptions = OutputOptions & Parameters<typeof coreListIssues>[0] & { labels: string[] };

type ListArgs = OutputOptions & { repo?: string; state?: string; label?: string[]; limit?: string };

export function parseListIssuesCliArgs(argv: string[]): ListOptions {
  const args = parseCommandArgs<ListArgs>(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    state: { type: "string" },
    label: { type: "string", multiple: true },
    limit: { type: "string" },
  }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: ListOptions = {
    help: args.help === true,
    repo: "",
    state: "open",
    labels: [],
    limit: 30,
    jq: args.jq,
    silent: args.silent === true,
    fields: args.fields,
  };
  if (options.help) return options;
  const repo = args.repo?.trim();
  if (args.state !== undefined) {
    const raw = args.state.trim().toLowerCase();
    const state = STATES.find((known) => known === raw);
    if (state === undefined) {
      throw parseError("--state must be one of: open, closed, all");
    }
    options.state = state;
  }
  for (const value of args.label ?? []) {
    // `gh issue list --label` takes a comma-separated list.
    const labels = value.split(",").map((label) => label.trim());
    if (labels.includes("")) {
      throw parseError("--label must be a non-empty string");
    }
    options.labels.push(...labels);
  }
  if (args.limit !== undefined) {
    options.limit = Number(args.limit);
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw parseError(`--limit must be a positive integer, got "${args.limit}"`);
    }
  }
  if (repo === undefined) {
    throw parseError("Listing issues requires --repo <owner/name>");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return { ...options, repo };
}

export async function listIssues(options: Parameters<typeof coreListIssues>[0], runtime: Parameters<typeof coreListIssues>[1] = {}) {
  return coreListIssues(options, runtime);
}

const SHELL: CommandShell<ListOptions, Awaited<ReturnType<typeof listIssues>>> = { parse: parseListIssuesCliArgs, operate: listIssues, usage: `${USAGE}\n` };

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
