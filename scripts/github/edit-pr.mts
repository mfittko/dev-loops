#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { booleanFlagValue, parsePrNumber, requireTokenValue, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  extractClosingIssueNumber,
  extractSliceRef,
  resolveExpectedIssueFromPrContext,
} from "@dev-loops/core/github/closing-ref-guard";
import { renderPrBodyFromIssue } from "../loop/detect-issue-refinement-artifact.mts";
import { resolveBody, writePrEdit } from "./_pr-body-write.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";

const USAGE = `Usage: edit-pr.mjs --repo <owner/name> --pr <number> [--title <t>] [--body <b> | --body-file <path>] [--add-assignee <u>] [--remove-assignee <u>] [--milestone <m>] [--base <branch>]
Edit PR title/body/assignees/milestone/base. Thin wrapper over \`gh pr edit\` — use this
instead of an agent-level raw \`gh pr edit\` so the loop's internal-tooling record
stays clean (siblings: view-pr.mjs, comment-issue.mjs; #1057).
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --pr <number>                 Pull request number
At least one edit:
  --title <t>                   New PR title
  --body <b>                    New PR body as a single argument
  --body-file <path>            Read the new body from a file (- reads stdin)
                                A body with a closing reference or a \`Refs #N [slice: <id>]\`
                                line gets its \`## Acceptance criteria\` and \`## Definition of
                                done\` sections and the \`Merge conditions, outside the
                                checklist:\` line rendered from the issue matrix before the
                                guards and the write, as \`pr create\` does. A slice id that no
                                \`Slice\` cell names is refused. A body with no linked issue, or
                                an issue with no valid matrix, is written as given. An
                                unreadable linked issue refuses the edit, as in \`pr create\`.
  --add-assignee <u>            Assignee to add (repeatable)
  --remove-assignee <u>         Assignee to remove (repeatable)
  --milestone <m>               Milestone to set (empty string clears it)
                                (--title/--body/--body-file reject empty or
                                whitespace-only values unless --allow-empty-body
                                allows an empty --body-file; use --milestone ""
                                only to clear the milestone)
  --base <branch>               Retarget the PR's base branch (forwarded to
                                \`gh pr edit --base\`); the sanctioned wrapper for
                                base retarget (never a raw \`gh pr edit --base\`).
                                Refuses an empty or whitespace-only value.
  --enforce-grill               Opt-in GRILL-SUBLOOP-NO-EMBED-SYNTHESIS (#1628):
                                refuse a body that embeds grill
                                transcript/synthesis/Q&A headings.
  --allow-empty-body            Allow a --body or --body-file that is only \`null\`, or an empty --body-file.
  --sync-checklists             Re-render the \`## Acceptance criteria\` and \`## Definition
                                of done\` sections and the \`Merge conditions, outside the
                                checklist:\` line from the live issue matrix and the live PR
                                body, then write that body. A label the PR body ticks stays
                                ticked while the render holds it; a ticked label the matrix no
                                longer holds is refused unless --allow-untick. Refuses --body and
                                --body-file in the same call. A \`Refs\` slice PR on a matrix with no
                                \`Slice\` column, or any slice PR whose id no \`Slice\` cell names, is
                                refused before the write; a \`pr-<N>\` slice id renders every row
                                (recovery: add or fix the \`Slice\` cell with \`issue edit\`, or
                                fix the \`[slice: <id>]\` line with \`edit-pr\`). An issue with no
                                valid matrix is refused and the PR body stays as written
                                (recovery: fix the issue matrix with \`issue edit\`, then rerun
                                the sync).
  --allow-untick                Allow only the loss of an existing tick when you
                                uncheck, delete or rename a row, or a heading edit
                                moves the row out of or into its AC/DoD scope.
                                Leave new or replacement AC/DoD rows unchecked
                                for verification.
  --allow-cross-issue           Waive the branch-derived closing-reference
                                mismatch guard for a deliberate cross-issue
                                reference. By default a new body whose closing
                                reference disagrees with the PR's resolved issue
                                (its branch slug \`issue-<N>\` / \`dl/issue-<N>-*\`,
                                else its closingIssuesReferences) is refused so a
                                swapped body cannot silently re-point the PR at
                                the wrong issue. The guard recognizes GitHub's
                                full closing-keyword vocabulary (close/fix/resolve
                                variants, any case), not only \`Closes\`/\`Fixes\`,
                                and checks every reference in the body.
ADR tripwire waiver lines: a body that adds, changes or removes an
\`adr-tripwire:allow\` line (compared with the PR's current body) is refused.
Add a decision record instead; the operator writes a waiver in the GitHub UI (ADR-TRIPWIRE-STANDING-WAIVER).
Spike no-merge marker (ADR 0293): a body that removes the
\`dev-loops:spike-pr no-merge\` marker from a spike PR, or moves it off the last non-empty body line, is refused, and so is a
body that adds it to a PR without it. Only \`pr create --spike-file\` binds it.
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "pr": 17, "edited": ["title", "body", ...] }
  After a \`Something went wrong\` gh error, a body-only edit is read back once; a landed body returns the same result plus "readBack": true.
  A lost body, or any other edited field, fails with a \`recovery\` field (read the PR with view-pr.mjs; rerun only when the change is missing).
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();
const parseError = buildParseError(USAGE);

export function parseEditPrCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      "add-assignee": { type: "string", multiple: true },
      "remove-assignee": { type: "string", multiple: true },
      milestone: { type: "string" },
      base: { type: "string" },
      "enforce-grill": { type: "boolean" },
      "allow-cross-issue": { type: "boolean" },
      "allow-untick": { type: "boolean" },
      "sync-checklists": { type: "boolean" },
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
    pr: undefined,
    title: undefined,
    body: undefined,
    bodyFile: undefined,
    addAssignees: [],
    removeAssignees: [],
    milestone: undefined,
    base: undefined,
    enforceGrill: false,
    allowCrossIssue: false,
    allowUntick: false,
    syncChecklists: false,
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
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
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
      const body = requireTokenValue(token, parseError);
      if (body.trim().length === 0) {
        throw parseError("--body must not be empty or whitespace-only");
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
    if (token.name === "milestone") {
      // Read the raw token value: an empty string is a valid milestone value
      // (`gh pr edit --milestone ""` clears it), so this deliberately does NOT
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
    if (token.name === "base") {
      // Read the raw value (not requireTokenValue, which reports a bare/empty
      // flag as "Missing value"): a missing, empty, or whitespace-only base is
      // all one refusal — a base retarget must name a real branch.
      if (typeof token.value !== "string" || token.value.trim().length === 0) {
        throw parseError("--base must not be empty or whitespace-only");
      }
      options.base = token.value.trim();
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
    if (token.name === "sync-checklists") {
      options.syncChecklists = booleanFlagValue(token.value);
      continue;
    }
    if (token.name === "allow-cross-issue") {
      // Boolean flag: bare enables; parseArgs also accepts `=value` for a
      // boolean, so honor an explicit `=false`/`=0` (disable) rather than
      // enabling on mere presence — enabling on `=false` would be a fail-open on
      // the guard's own escape hatch. Last occurrence wins.
      options.allowCrossIssue = booleanFlagValue(token.value);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("Editing a PR requires both --repo <owner/name> and --pr <number>");
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw parseError("--body and --body-file are mutually exclusive; pass only one");
  }
  if (options.syncChecklists && (options.body !== undefined || options.bodyFile !== undefined)) {
    throw parseError("--sync-checklists writes the rendered body itself; pass neither --body nor --body-file");
  }
  const hasEdit =
    options.syncChecklists ||
    options.title !== undefined ||
    options.body !== undefined ||
    options.bodyFile !== undefined ||
    options.addAssignees.length > 0 ||
    options.removeAssignees.length > 0 ||
    options.milestone !== undefined ||
    options.base !== undefined;
  if (!hasEdit) {
    throw parseError("Editing a PR requires at least one of --title/--body/--body-file/--sync-checklists/--add-assignee/--remove-assignee/--milestone/--base");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

const SLICE_RECOVERY = "add or fix the Slice cell with `issue edit`, or fix the `[slice: <id>]` line with `edit-pr` (a `pr-<N>` slice id renders every row)";

export async function editPr(options, runtime = {}) {
  const { env = process.env, ghCommand = "gh", run = runChild } = runtime;
  // --sync-checklists: the body to write is the live PR body with its checklist sections re-rendered from the
  // live issue matrix; it then passes every body guard of writePrEdit, the untick guard included.
  const syncBody = async (current, readPrContext) => {
    const ctx = await readPrContext();
    if (ctx === null || typeof ctx.body !== "string") {
      throw new Error(`--sync-checklists cannot read the body of PR #${current.pr} (gh pr view failed), so the checklists cannot be re-rendered — refusing on ambiguity (fail closed).`);
    }
    const issue = extractClosingIssueNumber(ctx.body) ?? extractSliceRef(ctx.body)?.issue ?? resolveExpectedIssueFromPrContext(ctx);
    if (issue === null) {
      throw new Error(`--sync-checklists cannot resolve the issue PR #${current.pr} is linked to (no slice line, closing reference, issue branch or closing issue); an issue-less PR has no matrix to render.`);
    }
    return renderPrBodyFromIssue(
      { prBody: ctx.body, repo: current.repo, issue, recovery: SLICE_RECOVERY, strictMatrix: true },
      { env, ghCommand, runChild: run },
    );
  };
  return writePrEdit(options, { ...runtime, syncBody });
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run = runChild } = {},
) {
  let options;
  try {
    options = parseEditPrCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const preflightError = preflightJqFilter(options.jq, { stderr }) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (preflightError !== undefined) return preflightError;
  let result;
  try {
    // A tracker-backed body gets the same checklist render as `pr create`, before every body guard and the write.
    if (options.body !== undefined || options.bodyFile !== undefined) {
      const prBody = await resolveBody(options);
      const issue = extractClosingIssueNumber(prBody) ?? extractSliceRef(prBody)?.issue ?? null;
      const body = issue === null ? prBody : await renderPrBodyFromIssue(
        { prBody, repo: options.repo, issue, recovery: SLICE_RECOVERY },
        { env, ghCommand, runChild: run },
      );
      options = { ...options, body, bodyFile: undefined };
    }
    result = await editPr(options, { env, ghCommand, run });
  } catch (error) {
    stderr.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof error?.recovery === "string" ? { recovery: error.recovery } : {}) })}\n`);
    return 1;
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
