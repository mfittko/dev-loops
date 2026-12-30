#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { booleanFlagValue, parseCommandArgs, parseIssueNumber, resolveBodyOrFile, runChild } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { assertIssuePromotable, assertWritableBody, editIssue as coreEditIssue } from "@dev-loops/core/github/issue-ops";
import { detectGrillEmbedHeading } from "@dev-loops/core/loop/issue-refinement-artifact";
import { assertLabelsAllowed, loadLabelAllowlist } from "@dev-loops/core/config/label-allowlist";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { assertBodyWriteAllowed } from "./edit-pr.mts";
import {
  COMMAND_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  runCommandCli,
  type CommandIo,
  type CommandShell,
  type OutputOptions,
} from "../lib/jq-output.mts";

interface EditIssueOptions extends OutputOptions {
  help: boolean;
  repo?: string;
  issue?: number;
  title?: string;
  body?: string;
  bodyFile?: string;
  addAssignees: string[];
  removeAssignees: string[];
  addLabels: string[];
  removeLabels: string[];
  milestone?: string;
  state?: "open" | "closed";
  reason?: "completed" | "not_planned";
  enforceGrill: boolean;
  allowUntick: boolean;
  allowEmptyBody: boolean;
}

interface Seams {
  loadAllowlist?: () => Promise<readonly string[]>;
  run?: typeof runChild;
}

type EditRequest = Partial<Omit<EditIssueOptions, "help" | "jq" | "silent" | "fields">>;

const USAGE = `Usage: edit-issue.mjs --repo <owner/name> --issue <number> [--title <t>] [--body <b> | --body-file <path>] [--add-assignee <u>] [--remove-assignee <u>] [--add-label <l>] [--remove-label <l>] [--milestone <m>] [--state <open|closed>] [--reason <completed|not_planned>]
Edit issue title/body/assignees/labels/milestone/state. Thin wrapper over \`gh issue edit\`
(plus \`gh issue close\`/\`gh issue reopen\` for --state) — use this instead of an
agent-level raw \`gh issue edit\`/\`gh issue close\`/\`gh issue reopen\` so the loop's
internal-tooling record stays clean (siblings: edit-pr.mjs, comment-issue.mjs).
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --issue <number>              Issue number
At least one edit:
  --title <t>                   New issue title
  --body <b>                    New issue body as a single argument
  --body-file <path>            Read the new body from a file (- reads stdin)
  --add-assignee <u>            Assignee to add (repeatable)
  --remove-assignee <u>         Assignee to remove (repeatable)
  --add-label <l>               Label to add (repeatable); must be listed in
                                workflow.labelAllowlist in .devloops
  --remove-label <l>            Label to remove (repeatable); not checked
  --milestone <m>               Milestone to set (empty string clears it)
                                (--title rejects empty or whitespace-only values;
                                --body/--body-file accept them only with
                                --allow-empty-body; use --milestone "" only
                                to clear the milestone)
  --state <open|closed>         Close or reopen the issue (a separate \`gh issue
                                close\`/\`gh issue reopen\` call, run after any
                                other edits above; valid alone or combined)
  --reason <completed|not_planned>
                                Close reason; only valid together with
                                --state closed
  --allow-untick                Allow a body that unticks or removes a checked
                                row (CHECKLIST-SCOPE-ONE-MODEL, #2898)
  --allow-empty-body            Allow a body that is empty or only "null" (refused by
                                default: it is a failed read written back)
  --enforce-grill               Opt-in GRILL-SUBLOOP-NO-EMBED-SYNTHESIS (#1628):
                                refuse a body that embeds grill
                                transcript/synthesis/Q&A headings.
ADR tripwire waiver lines: a body that adds, changes or removes an
\`adr-tripwire:allow\` line (compared with the current body) is refused.
Ownership: an edit with --body, --body-file, --add-label, --remove-label or --state on an issue
assigned to another human (also co-assigned with you) is refused with exit 1 and no write. The error
names the assignee and the recovery: ask them to unassign, or review the PR with
\`dev-loops loop startup --pr <pr> --review\`. A failed assignee or viewer read also refuses.
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "issue": 17, "edited": ["title", "body", ..., "state"] }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, label allowlist or ownership refusal, config load failure or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });

const FLAG: OptionSpec = { type: "boolean", read: booleanFlagValue };
const LIST: OptionSpec = { type: "string", multiple: true };
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  issue: { type: "string" },
  title: { type: "string" },
  // An empty value is left to the empty-body policy (--allow-empty-body).
  body: { type: "string", blank: "raw" },
  "body-file": { type: "string" },
  "add-assignee": LIST,
  "remove-assignee": LIST,
  "add-label": LIST,
  "remove-label": LIST,
  // An empty value clears the milestone.
  milestone: { type: "string", blank: "raw" },
  state: { type: "string" },
  reason: { type: "string" },
  "enforce-grill": FLAG,
  "allow-untick": FLAG,
  "allow-empty-body": FLAG,
};

// The trimmed value of an option that must name something.
function named(value: string, flag: string, noun: string) {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw parseError(`${flag} must be a non-empty ${noun}`);
  return trimmed;
}

interface ParsedEdit extends Omit<Partial<EditIssueOptions>, "issue" | "body" | "milestone"> {
  issue?: string;
  body?: string | null;
  milestone?: string | null;
  addAssignee?: string[];
  removeAssignee?: string[];
  addLabel?: string[];
  removeLabel?: string[];
}

export function parseEditIssueCliArgs(argv: readonly string[]): EditIssueOptions {
  const { issue, title, body, bodyFile, milestone, state, reason, addAssignee = [], removeAssignee = [], addLabel = [], removeLabel = [], help, repo, silent = false, jq, enforceGrill = false, allowUntick = false, allowEmptyBody = false, ...rest } =
    parseCommandArgs<ParsedEdit>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: EditIssueOptions = {
    help: false, repo: undefined, issue: undefined, title: undefined, body: undefined, bodyFile: undefined,
    addAssignees: [], removeAssignees: [], addLabels: [], removeLabels: [], milestone: undefined, state: undefined, reason: undefined,
    enforceGrill, allowUntick, allowEmptyBody, jq, silent, ...rest,
  };
  if (help) return { ...options, help };
  options.repo = repo?.trim();
  if (issue !== undefined) options.issue = parseIssueNumber(issue, parseError);
  if (title !== undefined) {
    if (title.trim().length === 0) throw parseError("--title must not be empty or whitespace-only");
    options.title = title;
  }
  if (body !== undefined) {
    if (body === null || body.startsWith("--")) throw parseError("Missing value for --body");
    options.body = body;
  }
  if (bodyFile !== undefined) options.bodyFile = named(bodyFile, "--body-file", "path");
  options.addAssignees = addAssignee.map((u) => named(u, "--add-assignee", "login"));
  options.removeAssignees = removeAssignee.map((u) => named(u, "--remove-assignee", "login"));
  options.addLabels = addLabel.map((l) => named(l, "--add-label", "label"));
  options.removeLabels = removeLabel.map((l) => named(l, "--remove-label", "label"));
  if (milestone !== undefined) {
    // An empty string is a valid milestone value (it clears the milestone). A whitespace-only value
    // is neither a clear nor a real milestone name, so it fails closed here.
    if (milestone === null) throw parseError("--milestone requires a value (use an empty string to clear)");
    if (milestone.length > 0 && milestone.trim().length === 0) {
      throw parseError('--milestone must be a milestone name or "" to clear (whitespace-only is not allowed)');
    }
    options.milestone = milestone;
  }
  if (state !== undefined) {
    const s = state.trim();
    if (s !== "open" && s !== "closed") throw parseError(`--state must be "open" or "closed" (got: "${s}")`);
    options.state = s;
  }
  if (reason !== undefined) {
    const r = reason.trim();
    if (r !== "completed" && r !== "not_planned") throw parseError(`--reason must be "completed" or "not_planned" (got: "${r}")`);
    options.reason = r;
  }
  if (options.repo === undefined || options.issue === undefined) {
    throw parseError("Editing an issue requires both --repo <owner/name> and --issue <number>");
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw parseError("--body and --body-file are mutually exclusive; pass only one");
  }
  if (options.body !== undefined && !options.allowEmptyBody) {
    if (options.body.trim().length === 0) throw parseError("--body must not be empty or whitespace-only");
    try {
      assertWritableBody(options.body, "--body");
    } catch (error) {
      throw parseError(error instanceof Error ? error.message : String(error));
    }
  }
  if (options.reason !== undefined && options.state !== "closed") {
    throw parseError("--reason is only valid together with --state closed");
  }
  const hasEdit =
    options.title !== undefined ||
    options.body !== undefined ||
    options.bodyFile !== undefined ||
    options.addAssignees.length > 0 ||
    options.removeAssignees.length > 0 ||
    options.addLabels.length > 0 ||
    options.removeLabels.length > 0 ||
    options.milestone !== undefined ||
    options.state !== undefined;
  if (!hasEdit) {
    throw parseError("Editing an issue requires at least one of --title/--body/--body-file/--add-assignee/--remove-assignee/--add-label/--remove-label/--milestone/--state");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

const loadCwdAllowlist = () => loadLabelAllowlist({ repoRoot: resolveRepoRoot(process.cwd()) });

export async function editIssue(options: EditRequest, { env = process.env, ghCommand = "gh", run = runChild, loadAllowlist = loadCwdAllowlist }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string } = {}) {
  // Refuse a label outside workflow.labelAllowlist before any gh call (docs/decisions/3796-label-allowlist.md).
  if ((options.addLabels ?? []).length > 0) assertLabelsAllowed(options.addLabels!, await loadAllowlist());
  // Never rewrite the body, labels or state of another human's issue; assignee-only edits stay open for claims.
  if (
    options.body !== undefined || options.bodyFile !== undefined || options.state !== undefined ||
    (options.addLabels ?? []).length > 0 || (options.removeLabels ?? []).length > 0
  ) {
    await assertIssuePromotable({ issueNumber: options.issue!, repo: options.repo!, env, runChild: (_gh: string, args: string[]) => run(ghCommand, args, env) });
  }
  // ADR-TRIPWIRE-STANDING-WAIVER: a PR is also an issue, so `gh issue edit` can
  // rewrite a PR body. A body write may not add, change or remove an
  // `adr-tripwire:allow` line; fail closed when the current body is unreadable.
  // The body is resolved once so stdin is read a single time.
  let snapshotDir;
  try {
  if (options.body !== undefined || options.bodyFile !== undefined) {
    const body = await resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody });
    let baseline;
    try {
      const view = await run(ghCommand, ["issue", "view", String(options.issue), "--repo", options.repo!, "--json", "body"], env);
      if (view && view.code === 0) baseline = JSON.parse(view.stdout).body;
    } catch {
      baseline = undefined;
    }
    assertBodyWriteAllowed({ baseline, body, subject: `#${options.issue}`, viewCommand: "gh issue view", allowUntick: options.allowUntick });
    // GRILL-SUBLOOP-NO-EMBED-SYNTHESIS: behind the --enforce-grill opt-in,
    // refuse a body that embeds grill transcript/synthesis/Q&A headings.
    const heading = options.enforceGrill ? detectGrillEmbedHeading(body) : null;
    if (heading !== null) {
      throw new Error(
        `GRILL-SUBLOOP-NO-EMBED-SYNTHESIS: issue body embeds grill material under heading \`## ${heading}\`; ` +
        `the raw grill transcript/synthesis/Q&A must stay in an ephemeral tmp artifact, not the durable issue body.`,
      );
    }
    // Forward the body that was just checked, never a re-read of the caller's
    // file (it may change after the guard ran). Stdin and file bodies go through
    // a private temp snapshot so a large body cannot exceed argv limits.
    if (options.bodyFile !== undefined) {
      snapshotDir = await mkdtemp(join(tmpdir(), "edit-issue-"));
      const snapshot = join(snapshotDir, "body.md");
      await writeFile(snapshot, body!, { mode: 0o600 });
      options = { ...options, bodyFile: snapshot };
    }
  }
    return await coreEditIssue(options, { env, ghCommand, run });
  } finally {
    if (snapshotDir !== undefined) await rm(snapshotDir, { recursive: true, force: true });
  }
}

const SHELL: CommandShell<EditIssueOptions, unknown, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseEditIssueCliArgs,
  operate: (options, { env, ghCommand, run, loadAllowlist }) => editIssue(options, { env, ghCommand, run, loadAllowlist }),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
