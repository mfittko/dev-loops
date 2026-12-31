#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseIssueNumber, parsePrNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { viewIssue as coreViewIssue, VIEW_ISSUE_DEFAULT_FIELDS } from "@dev-loops/core/github/issue-ops";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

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
  2  Wrong --jq or --fields selector, or a --jq path that matches no field`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

const NOUNS = {
  issue: { article: "an issue", parseNumber: parseIssueNumber },
  pr: { article: "a PR", parseNumber: parsePrNumber },
};

/** The options of a view command; `N` names the number. A help run holds only `help`. */
export type ViewOptions<N extends "issue" | "pr"> = OutputOptions & { repo: string; ghFields: string } & Record<N, number>;

type ViewArgs = OutputOptions & { repo?: string; issue?: string; pr?: string; json?: string };

// One parser for the two view scripts: `noun` is "issue" or "pr" and names the number flag.
export function parseViewCliArgs<N extends "issue" | "pr">(argv: string[], noun: N, defaultFields: string, parseError: (message: string) => Error): ViewOptions<N> {
  const { article, parseNumber } = NOUNS[noun];
  const args = parseCommandArgs<ViewArgs>(argv, { ...COMMAND_OPTIONS, repo: { type: "string" }, [noun]: { type: "string" }, json: { type: "string" } }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const base = { help: args.help === true, ghFields: defaultFields, fields: args.fields, jq: args.jq, silent: args.silent === true };
  // cast: the computed key loses the noun; the runner reads only `help` on this path.
  if (base.help) return { ...base, repo: "", [noun]: 0 } as ViewOptions<N>;
  const repo = args.repo?.trim();
  const raw = args[noun];
  const number = raw === undefined ? undefined : parseNumber(raw, parseError);
  if (args.json !== undefined) {
    const fields = args.json.split(",").map((f) => f.trim()).filter((f) => f.length > 0);
    if (fields.length === 0) {
      throw parseError("--json must list at least one field");
    }
    if (fields.some((f) => !/^[A-Za-z][A-Za-z0-9]*$/.test(f))) {
      throw parseError(`--json fields must be gh ${noun} view field names (letters/digits)`);
    }
    base.ghFields = fields.join(",");
  }
  if (repo === undefined || number === undefined) {
    throw parseError(`Viewing ${article} requires both --repo <owner/name> and --${noun} <number>`);
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  // cast: the computed key loses the noun.
  return { ...base, repo, [noun]: number } as ViewOptions<N>;
}

export function parseViewIssueCliArgs(argv: string[]) {
  return parseViewCliArgs(argv, "issue", DEFAULT_FIELDS, parseError);
}

type IssueTarget = Parameters<typeof coreViewIssue>[0] & { ghFields?: string };

export async function viewIssue(options: IssueTarget, runtime: Parameters<typeof coreViewIssue>[1] = {}) {
  return coreViewIssue({ ...options, fields: options.ghFields ?? options.fields }, runtime);
}

const SHELL: CommandShell<ViewOptions<"issue">, Awaited<ReturnType<typeof viewIssue>>> = { parse: parseViewIssueCliArgs, operate: viewIssue, usage: `${USAGE}\n`, jqRootKey: "issue" };

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
