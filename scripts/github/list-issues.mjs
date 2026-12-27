#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { listIssues as coreListIssues } from "@dev-loops/core/github/issue-ops";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, matchJqOutputToken, runReadCommandCli } from "../lib/jq-output.mjs";

const STATES = new Set(["open", "closed", "all"]);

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
const parseError = buildParseError(USAGE);

export function parseListIssuesCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      state: { type: "string" },
      label: { type: "string", multiple: true },
      limit: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    state: "open",
    labels: [],
    limit: 30,
    jq: undefined,
    silent: false,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "state") {
      const state = requireTokenValue(token, parseError).trim().toLowerCase();
      if (!STATES.has(state)) {
        throw parseError("--state must be one of: open, closed, all");
      }
      options.state = state;
      continue;
    }
    if (token.name === "label") {
      // `gh issue list --label` takes a comma-separated list.
      const labels = requireTokenValue(token, parseError).split(",").map((label) => label.trim());
      if (labels.includes("")) {
        throw parseError("--label must be a non-empty string");
      }
      options.labels.push(...labels);
      continue;
    }
    if (token.name === "limit") {
      const raw = requireTokenValue(token, parseError);
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1) {
        throw parseError(`--limit must be a positive integer, got "${raw}"`);
      }
      options.limit = value;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined) {
    throw parseError("Listing issues requires --repo <owner/name>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

export async function listIssues(options, runtime = {}) {
  return coreListIssues(options, runtime);
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  return runReadCommandCli({ parse: parseListIssuesCliArgs, operate: listIssues, usage: USAGE }, argv, io);
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
