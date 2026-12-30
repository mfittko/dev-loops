#!/usr/bin/env node
import { execFileSyncRecorded } from "@dev-loops/core/github/gh-call-log";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { assertLabelsAllowed, loadLabelAllowlist } from "@dev-loops/core/config/label-allowlist";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const USAGE = `Usage: create-label.mjs --repo <owner/name> --name <label> [--color <hex>] [--description <text>] [--force]
Create (or idempotently reuse) a GitHub label. Thin wrapper over \`gh label create\`
— use this instead of an agent-level raw \`gh label create\` so the loop's
internal-tooling record stays clean (siblings: comment-issue.mjs, edit-pr.mjs).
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
  1  Argument error, label allowlist refusal, config load failure or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message) => buildParseError(USAGE)(message);

export function parseCreateLabelCliArgs(argv) {
  const values = parseCommandArgs(argv, {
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
    return { help: true };
  }
  const repo = typeof values.repo === "string" ? values.repo.trim() : undefined;
  const name = typeof values.name === "string" ? values.name.trim() : undefined;
  if (!repo || !name) {
    throw parseError("Creating a label requires both --repo <owner/name> and --name <label>");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  const color = typeof values.color === "string" && values.color.trim().length > 0 ? values.color.trim() : "d73a4a";
  const description =
    typeof values.description === "string" && values.description.length > 0 ? values.description : undefined;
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

// Pure: assemble the `gh label create` argv. Exported so the arg shape can be
// tested without spawning gh.
export function buildLabelArgs({ repo, name, color, description, force }) {
  const args = ["label", "create", name, "--repo", repo, "--color", color];
  if (description !== undefined) {
    args.push("--description", description);
  }
  if (force) {
    args.push("--force");
  }
  return args;
}

export function createLabel(options, { ghCommand = "gh", exec = execFileSyncRecorded } = {}) {
  const args = buildLabelArgs(options);
  try {
    exec(ghCommand, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr : String(error?.stderr ?? "");
    // Without --force, gh errors if the label exists. Treat that as idempotent
    // success so re-runs are safe; any other failure propagates.
    if (!options.force && /already exists/i.test(stderr)) {
      return { ok: true, created: false, alreadyExists: true, name: options.name };
    }
    const detail = stderr.trim() || (error instanceof Error ? error.message : String(error));
    throw new Error(`gh label create failed: ${detail}`);
  }
  return { ok: true, created: true, name: options.name, color: options.color, repo: options.repo };
}

const loadCwdAllowlist = (cwd) => loadLabelAllowlist({ repoRoot: resolveRepoRoot(cwd ?? process.cwd()) });

async function operate(options, { cwd, ghCommand, exec, loadAllowlist = () => loadCwdAllowlist(cwd) }) {
  // Refuse a name outside workflow.labelAllowlist before any gh call (docs/decisions/3796-label-allowlist.md).
  assertLabelsAllowed([options.name], await loadAllowlist());
  return createLabel(options, { ghCommand, exec });
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseCreateLabelCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
