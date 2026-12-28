#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseIssueNumber, parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { viewIssue as coreViewIssue, VIEW_ISSUE_DEFAULT_FIELDS } from "@dev-loops/core/github/issue-ops";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, matchJqOutputToken, runReadCommandCli } from "../lib/jq-output.mts";

// Default issue facts a follow-up run reads: body + identity/state for AC
// checkbox sync and gate angles that need the linked issue. Callers needing a
// different set pass --json <fields> (a comma list with the field names of
// `gh issue view --json`).
const DEFAULT_FIELDS = VIEW_ISSUE_DEFAULT_FIELDS;

const USAGE = `Usage: view-issue.mjs --repo <owner/name> --issue <number> [--json <fields>]
Read issue facts (body/state/author/labels/etc.) under the field names of
\`gh issue view --json\` — use this instead of an agent-level raw \`gh issue view\`
so the loop's internal-tooling record stays clean (siblings: list-issues.mjs,
edit-issue.mjs, comment-issue.mjs, view-pr.mjs). This is the thin field-read
counterpart for issue bodies that list-issues.mjs does not return.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --issue <number>              Issue number
Optional:
  --json <fields>               Comma-separated field list
                                (default: ${DEFAULT_FIELDS})
                                Also: assignees, closed, closedAt, comments, id, milestone
Output (stdout, JSON):
  { "ok": true, "issue": { <requested fields> } }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
--jq resolves against the requested fields (.body and .issue.body both work; the requested fields are also addressable at the top level); a path matching no field exits 2 listing the real paths.
Exit codes:
  0  Success
  1  Argument error, unknown field or GitHub failure
  2  Invalid --jq filter, or a --jq path that matches no field`.trim();
const parseError = buildParseError(USAGE);

const NOUNS = {
  issue: { article: "an issue", parseNumber: parseIssueNumber },
  pr: { article: "a PR", parseNumber: parsePrNumber },
};

// One parser for the two view scripts: `noun` is "issue" or "pr" and names the number flag.
export function parseViewCliArgs(argv, noun, defaultFields, parseError) {
  const { article, parseNumber } = NOUNS[noun];
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      [noun]: { type: "string" },
      json: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    [noun]: undefined,
    ghFields: defaultFields,
    fields: undefined,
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
    if (token.name === noun) {
      options[noun] = parseNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "json") {
      const fields = requireTokenValue(token, parseError)
        .split(",")
        .map((f) => f.trim())
        .filter((f) => f.length > 0);
      if (fields.length === 0) {
        throw parseError("--json must list at least one field");
      }
      if (fields.some((f) => !/^[A-Za-z][A-Za-z0-9]*$/.test(f))) {
        throw parseError(`--json fields must be gh ${noun} view field names (letters/digits)`);
      }
      options.ghFields = fields.join(",");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options[noun] === undefined) {
    throw parseError(`Viewing ${article} requires both --repo <owner/name> and --${noun} <number>`);
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

export function parseViewIssueCliArgs(argv) {
  return parseViewCliArgs(argv, "issue", DEFAULT_FIELDS, parseError);
}

export async function viewIssue(options, runtime = {}) {
  return coreViewIssue({ ...options, fields: options.ghFields ?? options.fields }, runtime);
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  return runReadCommandCli({ parse: parseViewIssueCliArgs, operate: viewIssue, usage: USAGE, jqRootKey: "issue" }, argv, io);
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
