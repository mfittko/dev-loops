#!/usr/bin/env node
import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger, runChild } from "../_cli-primitives.mts";
import { unknownArgumentError, type OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { strictIsoDay } from "../loop/adr-waiver-markers.mts";
import {
  COMMAND_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  runCommandCli,
  type CommandIo,
  type CommandShell,
  type OutputOptions,
} from "../lib/jq-output.mts";

interface MilestoneOptions extends OutputOptions {
  help: boolean;
  action?: "create" | "edit";
  repo?: string;
  title?: string;
  milestone?: number;
  dueOn?: string;
  description?: string;
  state?: string;
}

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
const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  title: { type: "string" },
  milestone: { type: "string" },
  "due-on": { type: "string" },
  description: { type: "string" },
  state: { type: "string" },
};

const DEFAULT_RECOVERY = "Rerun the same milestone.mjs command once. On a repeat failure, hand the gh error to the operator.";

const refusal = (reason: string, message: string, recovery: string) => Object.assign(new Error(message), { reason, recovery });

interface ParsedMilestone extends Omit<Partial<MilestoneOptions>, "milestone"> {
  milestone?: string;
  _positional: string[];
}

export function parseMilestoneCliArgs(argv: readonly string[]): MilestoneOptions {
  const { _positional: positionals, milestone, repo, help, silent = false, jq, ...rest } =
    parseCommandArgs<ParsedMilestone>(argv, OPTIONS, parseError, { allowPositionals: true, flagPattern: /^--/u, positionalLabel: null });
  const options: MilestoneOptions = { help: false, action: undefined, repo: undefined, title: undefined, milestone: undefined, dueOn: undefined, description: undefined, state: undefined, jq, silent, ...rest };
  if (help) return { ...options, help };
  const [action, extra] = positionals;
  if (action !== undefined) {
    if (action !== "create" && action !== "edit") throw unknownArgumentError(action, parseError, { help: true });
    options.action = action;
  }
  if (extra !== undefined) throw unknownArgumentError(extra, parseError, { help: true });
  options.repo = repo?.trim();
  if (milestone !== undefined) options.milestone = parsePositiveInteger(milestone, "--milestone", parseError);
  const fail = (message: string, recovery: string) => Object.assign(parseError(message), { recovery });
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

export async function milestone(options: MilestoneOptions, { env = process.env, ghCommand = "gh", run = runChild }: { env?: NodeJS.ProcessEnv; ghCommand?: string; run?: typeof runChild } = {}) {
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

const SHELL: CommandShell<MilestoneOptions, unknown, { run?: typeof runChild }> = {
  usage: `${USAGE}\n`,
  parse: parseMilestoneCliArgs,
  operate: (options, { env, ghCommand, run }) => milestone(options, { env, ghCommand, run }),
  formatError: (error) => {
    const { reason, recovery } = (error ?? {}) as { reason?: string; recovery?: string };
    return JSON.stringify({ ok: false, reason, error: error instanceof Error ? error.message : String(error), recovery: recovery ?? DEFAULT_RECOVERY });
  },
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & { run?: typeof runChild }) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
