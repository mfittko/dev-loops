#!/usr/bin/env node
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePositiveInteger, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { strictIsoDay } from "../loop/adr-waiver-markers.mjs";
import {
  JQ_OUTPUT_PARSE_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  emitResult,
  matchJqOutputToken,
  preflightFieldsSpec,
  preflightJqFilter,
} from "../lib/jq-output.mjs";

const USAGE = `Usage: milestone.mjs create --repo <owner/name> --title <t> [--due-on YYYY-MM-DD] [--description <d>]
       milestone.mjs edit   --repo <owner/name> --milestone <number> [--title <t>] [--due-on YYYY-MM-DD] [--description <d>] [--state open|closed]
Create or edit a GitHub milestone. Main agent only: a spawned dev-loop subagent never runs it.
Raw \`gh api\` milestone writes are not the sanctioned path.
  edit takes the milestone number. Read it with
  \`view-issue.mjs --repo <owner/name> --issue <number> --json milestone\` on any issue in the
  milestone, or from the milestone.number field of an earlier result.
  edit needs at least one change. --due-on is a real calendar day, sent as <day>T00:00:00Z.
  A title that is already in use (open or closed) is refused with reason title_exists.
Output (stdout, JSON):
  { "ok": true, "action": "created", "repo": "owner/repo", "milestone": { "number": 3, "title": "v1.2.0", "state": "open", "dueOn": null, "description": null, "url": "https://..." } }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, refusal or gh failure
  2  Invalid --jq filter`.trim();
const parseError = buildParseError(USAGE);

const DEFAULT_RECOVERY = "Rerun the same milestone.mjs command once. On a repeat failure, hand the gh error to the operator.";

const refusal = (reason, message, recovery) => Object.assign(new Error(message), { reason, recovery });

export function parseMilestoneCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      title: { type: "string" },
      milestone: { type: "string" },
      "due-on": { type: "string" },
      description: { type: "string" },
      state: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = { help: false, action: undefined, repo: undefined, title: undefined, milestone: undefined, dueOn: undefined, description: undefined, state: undefined, jq: undefined, silent: false };
  for (const token of tokens) {
    if (token.kind === "positional") {
      if (options.action !== undefined || !["create", "edit"].includes(token.value)) throw parseError(`Unknown argument: ${token.value}`);
      options.action = token.value;
      continue;
    }
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    const value = () => requireTokenValue(token, parseError);
    if (token.name === "repo") options.repo = value().trim();
    else if (token.name === "title") options.title = value();
    else if (token.name === "milestone") options.milestone = parsePositiveInteger(value(), "--milestone", parseError);
    else if (token.name === "due-on") options.dueOn = value();
    else if (token.name === "description") options.description = value();
    else if (token.name === "state") options.state = value();
    else if (!matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const fail = (message, recovery) => Object.assign(parseError(message), { recovery });
  if (options.action === undefined || options.repo === undefined) {
    throw fail("A milestone command needs an action (create|edit) and --repo <owner/name>", "Rerun with create|edit and --repo <owner/name>.");
  }
  if (options.action === "create" && (options.title === undefined || options.milestone !== undefined || options.state !== undefined)) {
    throw fail("create requires --title and accepts only --due-on and --description besides", "Rerun create with --title <t> and no --milestone or --state.");
  }
  if (options.action === "edit") {
    if (options.milestone === undefined) throw fail("edit requires --milestone <number>", "Read the number with scripts/github/view-issue.mjs --repo <owner/name> --issue <number> --json milestone, on an issue in that milestone, and rerun.");
    if (options.title === undefined && options.dueOn === undefined && options.description === undefined && options.state === undefined) {
      throw fail("edit needs at least one of --title, --due-on, --description, --state", "Rerun edit with at least one change flag.");
    }
  }
  if (options.dueOn !== undefined && strictIsoDay(options.dueOn) === null) {
    throw fail(`--due-on must be a real calendar day written YYYY-MM-DD, got ${options.dueOn}`, "Rerun with --due-on YYYY-MM-DD.");
  }
  if (options.state !== undefined && !["open", "closed"].includes(options.state)) {
    throw fail("--state must be open or closed", "Rerun with --state open|closed.");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw fail(error instanceof Error ? error.message : String(error), "Rerun with --repo <owner/name>.");
  }
  return options;
}

export async function milestone(options, { env = process.env, ghCommand = "gh", run = runChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, `milestone ${options.action}`, { env });
  const creating = options.action === "create";
  const fields = { title: options.title, due_on: options.dueOn === undefined ? undefined : `${options.dueOn}T00:00:00Z`, description: options.description, state: options.state };
  const args = ["api", "-X", creating ? "POST" : "PATCH", `repos/${options.repo}/milestones${creating ? "" : `/${options.milestone}`}`];
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) args.push("-f", `${key}=${value}`);
  const result = await run(ghCommand, args, env);
  if (result.code !== 0) {
    // GitHub answers a title already in use with HTTP 422 `already_exists`.
    if (`${result.stdout}${result.stderr}`.includes("already_exists")) {
      throw refusal("title_exists", `A milestone titled ${JSON.stringify(options.title)} already exists in ${options.repo} (open or closed)`, "Pick another title, or edit the existing milestone by its number (scripts/github/view-issue.mjs --repo <owner/name> --issue <number> --json milestone, on an issue in that milestone).");
    }
    throw new Error(`gh api milestones failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }
  const m = JSON.parse(result.stdout);
  return {
    ok: true,
    action: creating ? "created" : "edited",
    repo: options.repo,
    milestone: { number: m.number, title: m.title, state: m.state, dueOn: m.due_on ?? null, description: m.description ?? null, url: m.html_url },
  };
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run = runChild } = {},
) {
  let options;
  try {
    options = parseMilestoneCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Validate --jq before the write so a bad filter cannot fail after the milestone changed.
  const jqSyntaxError = preflightJqFilter(options.jq, { stderr });
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const fieldsError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (fieldsError !== undefined) return fieldsError;
  let result;
  try {
    result = await milestone(options, { env, ghCommand, run });
  } catch (error) {
    stderr.write(`${JSON.stringify({ ok: false, reason: error?.reason, error: error instanceof Error ? error.message : String(error), recovery: error?.recovery ?? DEFAULT_RECOVERY })}\n`);
    return 1;
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
