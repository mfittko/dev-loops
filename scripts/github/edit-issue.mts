#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { booleanFlagValue, parseIssueNumber, requireTokenValue, resolveBodyOrFile, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { assertIssuePromotable, assertWritableBody, editIssue as coreEditIssue } from "@dev-loops/core/github/issue-ops";
import { detectGrillEmbedHeading } from "@dev-loops/core/loop/issue-refinement-artifact";
import { assertLabelsAllowed, loadLabelAllowlist } from "@dev-loops/core/config/label-allowlist";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { assertBodyWriteAllowed } from "./_pr-body-write.mts";
import { parseArgs } from "node:util";
import {
  JQ_OUTPUT_PARSE_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  emitResult,
  matchJqOutputToken,
  preflightFieldsSpec,
  preflightJqFilter,
} from "../lib/jq-output.mts";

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
const parseError = buildParseError(USAGE);

export function parseEditIssueCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      issue: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      "add-assignee": { type: "string", multiple: true },
      "remove-assignee": { type: "string", multiple: true },
      "add-label": { type: "string", multiple: true },
      "remove-label": { type: "string", multiple: true },
      milestone: { type: "string" },
      state: { type: "string" },
      reason: { type: "string" },
      "enforce-grill": { type: "boolean" },
      "allow-untick": { type: "boolean" },
      "allow-empty-body": { type: "boolean" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    issue: undefined,
    title: undefined,
    body: undefined,
    bodyFile: undefined,
    addAssignees: [],
    removeAssignees: [],
    addLabels: [],
    removeLabels: [],
    milestone: undefined,
    state: undefined,
    reason: undefined,
    enforceGrill: false,
    allowUntick: false,
    allowEmptyBody: false,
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
    if (token.name === "issue") {
      options.issue = parseIssueNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "title") {
      const title = requireTokenValue(token, parseError);
      if (title.trim().length === 0) {
        throw parseError("--title must not be empty or whitespace-only");
      }
      options.title = title;
      continue;
    }
    if (token.name === "body") {
      // An empty value is left to the post-loop empty-body policy (--allow-empty-body).
      const body = token.value;
      if (typeof body !== "string" || body.startsWith("--")) {
        throw parseError(`Missing value for ${token.rawName}`);
      }
      options.body = body;
      continue;
    }
    if (token.name === "body-file") {
      const rawPath = requireTokenValue(token, parseError).trim();
      if (rawPath.length === 0) {
        throw parseError("--body-file must be a non-empty path");
      }
      options.bodyFile = rawPath;
      continue;
    }
    if (token.name === "add-assignee") {
      const u = requireTokenValue(token, parseError).trim();
      if (u.length === 0) throw parseError("--add-assignee must be a non-empty login");
      options.addAssignees.push(u);
      continue;
    }
    if (token.name === "remove-assignee") {
      const u = requireTokenValue(token, parseError).trim();
      if (u.length === 0) throw parseError("--remove-assignee must be a non-empty login");
      options.removeAssignees.push(u);
      continue;
    }
    if (token.name === "add-label") {
      const l = requireTokenValue(token, parseError).trim();
      if (l.length === 0) throw parseError("--add-label must be a non-empty label");
      options.addLabels.push(l);
      continue;
    }
    if (token.name === "remove-label") {
      const l = requireTokenValue(token, parseError).trim();
      if (l.length === 0) throw parseError("--remove-label must be a non-empty label");
      options.removeLabels.push(l);
      continue;
    }
    if (token.name === "milestone") {
      // Read the raw token value: an empty string is a valid milestone value
      // (`gh issue edit --milestone ""` clears it), so this deliberately does NOT
      // go through requireTokenValue (which rejects empty). Guard only a truly
      // missing value (`--milestone` with no following token). A whitespace-only
      // value is neither a clear nor a real milestone name — fail closed rather
      // than forwarding it to gh for a less actionable error.
      if (typeof token.value !== "string") {
        throw parseError("--milestone requires a value (use an empty string to clear)");
      }
      if (token.value.length > 0 && token.value.trim().length === 0) {
        throw parseError('--milestone must be a milestone name or "" to clear (whitespace-only is not allowed)');
      }
      options.milestone = token.value;
      continue;
    }
    if (token.name === "state") {
      const s = requireTokenValue(token, parseError).trim();
      if (s !== "open" && s !== "closed") {
        throw parseError(`--state must be "open" or "closed" (got: "${s}")`);
      }
      options.state = s;
      continue;
    }
    if (token.name === "reason") {
      const r = requireTokenValue(token, parseError).trim();
      if (r !== "completed" && r !== "not_planned") {
        throw parseError(`--reason must be "completed" or "not_planned" (got: "${r}")`);
      }
      options.reason = r;
      continue;
    }
    if (token.name === "enforce-grill") {
      options.enforceGrill = booleanFlagValue(token.value);
      continue;
    }
    if (token.name === "allow-empty-body") {
      options.allowEmptyBody = booleanFlagValue(token.value);
      continue;
    }
    if (token.name === "allow-untick") {
      options.allowUntick = booleanFlagValue(token.value);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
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

export async function editIssue(options, { env = process.env, ghCommand = "gh", run = runChild, loadAllowlist = loadCwdAllowlist } = {}) {
  // Refuse a label outside workflow.labelAllowlist before any gh call (docs/decisions/3796-label-allowlist.md).
  if ((options.addLabels ?? []).length > 0) assertLabelsAllowed(options.addLabels, await loadAllowlist());
  // Never rewrite the body, labels or state of another human's issue; assignee-only edits stay open for claims.
  if (
    options.body !== undefined || options.bodyFile !== undefined || options.state !== undefined ||
    (options.addLabels ?? []).length > 0 || (options.removeLabels ?? []).length > 0
  ) {
    await assertIssuePromotable({ issueNumber: options.issue, repo: options.repo, env, runChild: (_gh, args) => run(ghCommand, args, env) });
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
      const view = await run(ghCommand, ["issue", "view", String(options.issue), "--repo", options.repo, "--json", "body"], env);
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
      await writeFile(snapshot, body, { mode: 0o600 });
      options = { ...options, bodyFile: snapshot };
    }
  }
    return await coreEditIssue(options, { env, ghCommand, run });
  } finally {
    if (snapshotDir !== undefined) await rm(snapshotDir, { recursive: true, force: true });
  }
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run = runChild, loadAllowlist } = {},
) {
  let options;
  try {
    options = parseEditIssueCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Reject a syntactically invalid --jq BEFORE the mutation below, so a
  // malformed filter can never edit the issue then fail (BASE-JQ-OUTPUT-
  // GUARANTEE would otherwise catch it after the fact -> ok:false on a call
  // that already succeeded -> a caller retry double-edits).
  const jqSyntaxError = preflightJqFilter(options.jq, { stderr });
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const fieldsSyntaxError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (fieldsSyntaxError !== undefined) return fieldsSyntaxError;
  let result;
  try {
    result = await editIssue(options, { env, ghCommand, run, loadAllowlist });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
