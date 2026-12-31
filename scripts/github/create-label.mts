#!/usr/bin/env node
import { createLabel } from "@dev-loops/core/github/issue-writes";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { assertLabelsAllowed, loadLabelAllowlist } from "@dev-loops/core/config/label-allowlist";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage: create-label.mjs --repo <owner/name> --name <label> [--color <hex>] [--description <text>] [--force]
Create (or idempotently reuse) a GitHub label. Use this instead of an agent-level
raw \`gh label create\` so the loop's internal-tooling record stays clean
(siblings: comment-issue.mjs, edit-pr.mjs).
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --name <label>                Label name to create; must be listed in
                                workflow.labelAllowlist in .devloops
Optional:
  --color <hex>                 Hex color without '#' (default: d73a4a)
  --description <text>          Label description
  --force                       Update the label if it already exists
Output (stdout, JSON):
  { "ok": true, "created": true, "name": "gate:full", "color": "d73a4a", "repo": "owner/repo" }
  { "ok": true, "created": false, "alreadyExists": true, "name": "gate:full" }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (created or already exists)
  1  Argument error, label allowlist refusal, config load failure or GitHub failure
  2  Wrong --jq or --fields selector`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface Label {
  repo: string;
  name: string;
  color: string;
  description?: string;
  force?: boolean;
}

type LabelOptions = OutputOptions & Label;

type LabelArgs = OutputOptions & { repo?: string; name?: string; color?: string; description?: string; force?: boolean };

export function parseCreateLabelCliArgs(argv: string[]): LabelOptions {
  const values = parseCommandArgs<LabelArgs>(argv, {
    ...COMMAND_OPTIONS,
    // This command reads --silent=false as false.
    silent: { type: "boolean", short: "s" },
    repo: { type: "string" },
    name: { type: "string" },
    color: { type: "string" },
    description: { type: "string" },
    force: { type: "boolean" },
  }, parseError, { positionalLabel: null });
  if (values.help) {
    return { help: true, repo: "", name: "", color: "" };
  }
  const repo = values.repo?.trim();
  const name = values.name?.trim();
  if (!repo || !name) {
    throw parseError("Creating a label requires both --repo <owner/name> and --name <label>");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  const color = values.color?.trim().replace(/^#/, "") || "d73a4a";
  const description = values.description || undefined;
  return {
    help: false,
    repo,
    name,
    color,
    description,
    force: values.force === true,
    jq: values.jq,
    silent: values.silent === true,
    fields: values.fields,
  };
}

async function createOrReuseLabel(options: Label, runtime: { env?: NodeJS.ProcessEnv; run?: unknown }) {
  try {
    await createLabel(options, runtime);
  } catch (error) {
    // Without --force, an existing label is an idempotent success so re-runs are safe.
    if ((error as { writeReason?: string }).writeReason === "already exists") {
      return { ok: true, created: false, alreadyExists: true, name: options.name };
    }
    throw error;
  }
  return { ok: true, created: true, name: options.name, color: options.color, repo: options.repo };
}

const loadCwdAllowlist = (cwd?: string) => loadLabelAllowlist({ repoRoot: resolveRepoRoot(cwd ?? process.cwd()) });

interface Seams {
  loadAllowlist?: () => ReturnType<typeof loadLabelAllowlist>;
}

async function operate(options: LabelOptions, { cwd, env, run, loadAllowlist = () => loadCwdAllowlist(cwd) }: CommandContext & Seams) {
  // Refuse a name outside workflow.labelAllowlist before any GitHub call (docs/decisions/3796-label-allowlist.md).
  assertLabelsAllowed([options.name], await loadAllowlist());
  return createOrReuseLabel(options, { env, run });
}

const SHELL: CommandShell<LabelOptions, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCreateLabelCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
