#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { booleanFlagValue, parsePrNumber, requireTokenValue, resolveBodyOrFile, runChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { CHECKBOX_ROW_RE, checklistLineScopes, detectGrillEmbedHeading } from "@dev-loops/core/loop/issue-refinement-artifact";
import {
  detectClosingKeyword,
  extractClosingIssueNumber,
  extractSliceRef,
  resolveExpectedIssueFromPrContext,
  resolveClosingRefMismatch,
} from "@dev-loops/core/github/closing-ref-guard";
import { renderPrBodyFromIssue } from "../loop/detect-issue-refinement-artifact.mjs";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { waiverLineChangeRefusal } from "../loop/adr-waiver-markers.mjs";
import { hasSpikePrMarker } from "./_spike-pr-marker.mjs";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";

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
const WENT_WRONG = "Something went wrong";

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

// Fail closed on an empty / whitespace-only file so a blank --body-file cannot
// silently clear the PR body unless --allow-empty-body (USAGE promises
// --body/--title reject empties). allowStdin: `--body-file -` reads stdin (fd 0).
const resolveBody = (options) => resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody });

// PR-only (ADR 0293): the spike no-merge marker must not change. editIssue never calls this.
function assertSpikeMarkerUnchanged({ baseline, body, subject }) {
  if (typeof baseline !== "string") return; // assertBodyWriteAllowed refuses an unreadable baseline
  if (hasSpikePrMarker(baseline) && !hasSpikePrMarker(body)) throw new Error(`refusing to remove the spike no-merge marker from ${subject} or move it off the last non-empty body line.`);
  if (!hasSpikePrMarker(baseline) && hasSpikePrMarker(body)) throw new Error(`refusing to add the spike no-merge marker to ${subject}: only spike PR creation binds it.`);
}

// The shared body-write guard of edit-pr and edit-issue: the baseline body must be readable, and
// the body may not change an `adr-tripwire:allow` line or untick a
// checked row. `subject` names the target.
export function assertBodyWriteAllowed({ baseline, body, subject, viewCommand, allowUntick = false }) {
  if (typeof baseline !== "string") {
    throw new Error(
      `ADR-TRIPWIRE-STANDING-WAIVER: cannot read the current body of ${subject} (${viewCommand} failed), so its \`adr-tripwire:allow\` lines cannot be compared — refusing on ambiguity (fail closed).`,
    );
  }
  const waiverRefusal = waiverLineChangeRefusal({ currentBody: baseline, nextBody: body, action: "write" });
  if (waiverRefusal) throw new Error(waiverRefusal);
  const unticked = untickedRows(baseline, body);
  if (unticked.length > 0 && !allowUntick) {
    const recovery = viewCommand === "gh pr view"
      ? "Edit from the current body. Pass --allow-untick only to remove the old tick. Leave new or replacement AC/DoD rows unchecked for verification."
      : "Edit from the current body, or pass --allow-untick for a deliberate change.";
    throw new Error(`CHECKLIST-SCOPE-ONE-MODEL: refusing to untick or remove ${unticked.length} checked row(s) on ${subject} (unticked, deleted, reworded, or moved into or out of its AC/DoD scope): ${unticked.map((l) => JSON.stringify(l)).join("; ")}. ${recovery}`);
  }
}

// Read the PR's own facts needed to resolve the issue it is expected to close:
// its head branch slug, its GitHub-derived closingIssuesReferences and its
// current body (the waiver-line baseline). Returns
// null when the read fails, so the caller can fail closed on ambiguity.
// Injectable via the editPr `fetchPrContext` option for tests.
async function defaultFetchPrContext(options, { run, ghCommand, env }) {
  let result;
  try {
    result = await run(
      ghCommand,
      ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "headRefName,closingIssuesReferences,body"],
      env,
    );
  } catch {
    return null;
  }
  if (!result || result.code !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return { headRefName: parsed.headRefName, closingIssuesReferences: parsed.closingIssuesReferences, body: parsed.body };
  } catch {
    return null;
  }
}

// Build the `gh pr edit` args and the parallel `edited` list (which fields were
// touched) so callers get a stable summary without re-reading the PR.
function buildEditArgs(options, body) {
  const args = ["pr", "edit", String(options.pr), "--repo", options.repo];
  const edited = [];
  if (options.title !== undefined) {
    args.push("--title", options.title);
    edited.push("title");
  }
  // The body was resolved and checked once; forward that text inline so gh
  // never re-reads a caller path (or an exhausted stdin) whose bytes could differ.
  if (body !== undefined) {
    args.push("--body", body);
    edited.push("body");
  }
  for (const u of options.addAssignees) {
    args.push("--add-assignee", u);
  }
  if (options.addAssignees.length > 0) edited.push("add-assignee");
  for (const u of options.removeAssignees) {
    args.push("--remove-assignee", u);
  }
  if (options.removeAssignees.length > 0) edited.push("remove-assignee");
  if (options.milestone !== undefined) {
    args.push("--milestone", options.milestone);
    edited.push("milestone");
  }
  if (options.base !== undefined) {
    args.push("--base", options.base);
    edited.push("base");
  }
  return { args, edited };
}

// Labels of `[x]` rows in currentBody that nextBody no longer carries as `[x]`:
// unticked, deleted, reworded or moved between scopes rows, across every checkbox in the body. Counts
// per label, so one lost occurrence of a duplicated label is reported.
export function untickedRows(currentBody, nextBody, { acDodOnly = false } = {}) {
  // Fence-aware and scope-keyed (CHECKLIST-SCOPE-ONE-MODEL): the key is the row's AC/DoD/other scope plus its label, from the
  // same checklistLineScopes the tick path uses. A rename inside one scope keeps the row; a heading edit that moves a
  // checked row into or out of a scope loses it. Rows inside fenced code have no scope and do not count.
  const checked = (body) => {
    const scopes = checklistLineScopes(body);
    return body.split(/\r?\n/u).flatMap((line, i) => {
      const scope = scopes[i];
      const m = scope === undefined || (acDodOnly && scope === null) ? null : CHECKBOX_ROW_RE.exec(line);
      const label = m?.[5].trim();
      return m && m[4] !== " " && label ? [{ key: `${scope}\u0000${label}`, label }] : [];
    });
  };
  const remaining = new Map();
  for (const r of checked(nextBody)) remaining.set(r.key, (remaining.get(r.key) ?? 0) + 1);
  return checked(currentBody).filter((r) => {
    const left = remaining.get(r.key) ?? 0;
    if (left > 0) remaining.set(r.key, left - 1);
    return left === 0;
  }).map((r) => r.label);
}

export async function editPr(
  options,
  { env = process.env, ghCommand = "gh", run = runChild, fetchPrContext = defaultFetchPrContext, currentBody, allowTick = false } = {},
) {
  assertGithubWriteStubbedInTestMode(run, "pr edit/close", { env });
  // ADR-TRIPWIRE-STANDING-WAIVER: a body edit may not add, change or remove an
  // `adr-tripwire:allow` line. `currentBody` lets a caller
  // that just read the body (checkbox ticking) skip the baseline fetch.
  let prContext;
  const readPrContext = async () => {
    if (prContext === undefined) prContext = await fetchPrContext(options, { run, ghCommand, env });
    return prContext;
  };
  // --sync-checklists: the body to write is the live PR body with its checklist sections re-rendered from the
  // live issue matrix; it then passes every body guard below, the untick guard included.
  if (options.syncChecklists) {
    const ctx = await readPrContext();
    if (ctx === null || typeof ctx.body !== "string") {
      throw new Error(`--sync-checklists cannot read the body of PR #${options.pr} (gh pr view failed), so the checklists cannot be re-rendered — refusing on ambiguity (fail closed).`);
    }
    const issue = extractClosingIssueNumber(ctx.body) ?? extractSliceRef(ctx.body)?.issue ?? resolveExpectedIssueFromPrContext(ctx);
    if (issue === null) {
      throw new Error(`--sync-checklists cannot resolve the issue PR #${options.pr} is linked to (no slice line, closing reference, issue branch or closing issue); an issue-less PR has no matrix to render.`);
    }
    const body = await renderPrBodyFromIssue(
      { prBody: ctx.body, repo: options.repo, issue, recovery: SLICE_RECOVERY, strictMatrix: true },
      { env, ghCommand, runChild: run },
    );
    options = { ...options, body };
  }
  // CLOSING-REF-BRANCH-MISMATCH: when the edit sets a body carrying a
  // `Closes`/`Fixes` reference, refuse it when that reference disagrees with the
  // issue the PR is expected to close (resolved from its branch slug, else its
  // closingIssuesReferences) so a swapped body cannot silently re-point the PR
  // at the wrong issue. A body with no closing reference, a PR with no
  // resolvable issue (issue-less), and --allow-cross-issue all pass. Resolving
  // the body here also consumes `--body-file -` (stdin) once; it is forwarded
  // inline so the grill check and buildEditArgs never re-read the exhausted fd 0.
  let guardBody;
  if (options.body !== undefined || options.bodyFile !== undefined) {
    guardBody = await resolveBody(options);
    const baseline = typeof currentBody === "string" ? currentBody : (await readPrContext())?.body;
    // ADR 0293: the spike marker guard applies to every PR body write.
    assertSpikeMarkerUnchanged({ baseline, body: guardBody, subject: `PR #${options.pr}` });
    assertBodyWriteAllowed({ baseline, body: guardBody, subject: `PR #${options.pr}`, viewCommand: "gh pr view", allowUntick: options.allowUntick });
    if (allowTick !== true) {
      const ticked = untickedRows(guardBody, baseline, { acDodOnly: true });
      if (ticked.length > 0) {
        throw new Error(`CHECKLIST-SCOPE-ONE-MODEL: refusing to add ${ticked.length} checked row(s) to Acceptance criteria or Definition of done on PR #${options.pr}: ${ticked.map((label) => JSON.stringify(label)).join("; ")}. Leave the boxes unchecked for the pre_approval verdict poster; on a PR with no linked issue, hand the verified labels to the operator, who runs tick-verified-checkboxes.mjs. Agents never tick.`);
      }
    }
    if (!options.allowCrossIssue && detectClosingKeyword(guardBody)) {
      const ctx = await readPrContext();
      if (ctx === null) {
        throw new Error(
          `CLOSING-REF-BRANCH-MISMATCH: cannot verify the issue PR #${options.pr} is expected to close (gh pr view failed), so the body's closing reference cannot be checked — refusing on ambiguity (fail closed). Pass --allow-cross-issue to record a deliberate cross-issue reference.`,
        );
      }
      const refusal = resolveClosingRefMismatch({
        body: guardBody,
        expectedIssue: resolveExpectedIssueFromPrContext(ctx),
        allowCrossIssue: false,
      });
      if (refusal) throw new Error(refusal);
    }
    // GRILL-SUBLOOP-NO-EMBED-SYNTHESIS: behind the --enforce-grill opt-in,
    // refuse to write a body that embeds grill transcript/synthesis/Q&A headings
    // (the raw Q&A and synthesis belong in an ephemeral tmp artifact, not the
    // durable PR body). Judgment-bound grill clauses stay agent-level.
    const heading = options.enforceGrill ? detectGrillEmbedHeading(guardBody) : null;
    if (heading !== null) {
      throw new Error(
        `GRILL-SUBLOOP-NO-EMBED-SYNTHESIS: PR body embeds grill material under heading \`## ${heading}\`; ` +
        `the raw grill transcript/synthesis/Q&A must stay in an ephemeral tmp artifact, not the durable PR body.`,
      );
    }
  }
  const { args, edited } = buildEditArgs(options, guardBody);
  const result = await run(ghCommand, args, env);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    if (!detail.includes(WENT_WRONG)) throw new Error(`gh pr edit failed: ${detail}`);
    // GitHub can land the write and still return this error: read a body-only edit back once before reporting a failure.
    if (edited.length === 1 && edited[0] === "body") {
      const view = await run(ghCommand, ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "body"], env).catch(() => null);
      let live;
      try { live = view?.code === 0 ? JSON.parse(view.stdout).body : undefined; } catch { live = undefined; }
      const normalize = (text) => text.replace(/\r\n/gu, "\n").trimEnd();
      if (typeof live === "string" && normalize(live) === normalize(guardBody)) {
        return { ok: true, repo: options.repo, pr: options.pr, edited, readBack: true };
      }
    }
    throw Object.assign(new Error(`gh pr edit failed: ${detail}`), {
      recovery: `Read PR #${options.pr} with view-pr.mjs and rerun edit-pr only when the change is missing.`,
    });
  }
  return { ok: true, repo: options.repo, pr: options.pr, edited };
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
