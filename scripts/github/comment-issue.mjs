#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseIssueNumber, parseAllowedRefsCsv, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { assertIssuePromotable, commentIssue as coreCommentIssue, resolveCommentBody } from "@dev-loops/core/github/issue-ops";
import { parseArgs } from "node:util";
import { createPiAdapter } from "@dev-loops/core/harness";
import { labelToLevel, resolvePriorities } from "@dev-loops/core/config";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { fetchSpecChangeFacts, interpretRefinementGrillState, GRILL_STATE } from "@dev-loops/core/loop/refinement-grill-state";
import { buildGrillFactsSnapshot } from "@dev-loops/core/loop/issue-refinement-artifact";
import { LOGICAL_COLUMN, loadBoardConfig, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { enqueueBoardItem } from "./create-pr.mjs";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { repoLinkedDocResolver } from "../loop/detect-issue-refinement-artifact.mjs";
import {
  JQ_OUTPUT_PARSE_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  emitResult,
  matchJqOutputToken,
  preflightFieldsSpec,
  preflightJqFilter,
} from "../lib/jq-output.mjs";

const USAGE = `Usage: comment-issue.mjs --repo <owner/name> --issue <number> (--body <text> | --body-file <path>)
Post a comment on a GitHub issue. Thin wrapper over \`gh issue comment\` — use this
instead of an agent-level raw \`gh issue comment\` so the loop's internal-tooling
record stays clean (#993; the read-side siblings are list-issues.mjs / fetch-ci-logs.mjs).
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --issue <number>              Issue number to comment on
  --body <text>                 Comment body as a single argument
  --body-file <path>            Read the comment body from a file (preserves
                                newlines; alternative to --body; - reads stdin)
Optional:
  --allowed-refs <csv>          Comma-separated numeric issue/PR ids to allow as
                                deliberate cross-references in the body (the
                                no-ids-in-comments guard refuses any other #<digits>)
  --standing-authorization      Assert a recorded standing operator authorization. Clears
                                only the Copilot body-disposition \`operator\` marker.
                                Accepted forms: bare, =true, =1. Any other value keeps the refusal.
  --operator-input              Relayed operator input that adds to or changes a spec. Posts the body
                                unmarked. Bare form only; any =<value> is an error. Refused when the
                                first non-empty line is already marked (see Marker).
Marker: the posted body starts with \`<!-- dev-loops:comment -->\` unless its first non-empty line already
starts with \`<!-- dev-loops:\` or is the grill results heading, so the grill's spec-changed check skips it,
unless \`--operator-input\` is set, which posts the body unmarked so that it counts.
Attribution: every posted body ends with the line \`*Posted by <harness> through dev-loops*\`, taken from
the runtime environment in the order Claude Code, Codex, Pi, or \`*Posted through dev-loops*\` without
evidence. The variables are inherited: a Pi or Codex session started from a Claude Code shell is named
Claude Code, and a Pi session started from a Codex shell is named Codex. The line is no proof of identity
and no approval, and a comment without it proves nothing about its author. Do not add your own signature line.
Closing italic lines of the body that start with \`Posted by \` or \`Posted through \` are removed before the post.
Refusal: a body with an operator-owned line (\`approve merge\`, \`approve light-track\`, \`approve release v<version>\`,
\`adr-tripwire:allow\`, or a Copilot \`operator\` marker without the flag) is refused with
OPERATOR-OWNED-LINE, exit 1, no GitHub write. \`--allowed-refs\` never clears it. The human posts the line.
Ownership: a grill results comment on an issue assigned to another human (also co-assigned with you) is
refused with exit 1, no comment and no board write. The error names the assignee and the recovery: ask
them to unassign, or review the PR with \`dev-loops loop startup --pr <pr> --review\`. A failed assignee
or viewer read also refuses. Other comments read no assignees.
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "issue": 17, "commentUrl": "https://github.com/owner/repo/issues/17#issuecomment-123" }
Board: a grill results comment on a grill-clean level P0 or P1 issue (labels from the .devloops
priorities key) moves its card to Next Up (added when missing) and lands by its priority label. A repo with no board makes no board call. The
step has a 20 s budget. A board failure writes one plaintext stderr line starting
\`board: grill-clean promotion failed:\` and leaves exit 0 and the stdout JSON unchanged.
Error output (stderr, JSON; the board line above is the one plaintext exception on exit 0):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, ownership refusal or gh failure
  2  Invalid --jq filter`.trim();
const parseError = buildParseError(USAGE);

export function parseCommentIssueCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      issue: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      "allowed-refs": { type: "string" },
      "standing-authorization": { type: "boolean" },
      "operator-input": { type: "boolean" },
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
    body: undefined,
    bodyFile: undefined,
    allowedRefs: [],
    standingAuthorization: false,
    operatorInput: false,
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
    if (token.name === "body") {
      options.body = requireTokenValue(token, parseError);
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
    if (token.name === "standing-authorization") {
      options.standingAuthorization = token.value === undefined || /^(?:true|1)$/iu.test(String(token.value).trim());
      continue;
    }
    if (token.name === "operator-input") {
      if (token.value !== undefined) throw parseError("--operator-input takes no value");
      options.operatorInput = true;
      continue;
    }
    if (token.name === "allowed-refs") {
      options.allowedRefs = parseAllowedRefsCsv(requireTokenValue(token, parseError), "--allowed-refs", parseError);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.issue === undefined) {
    throw parseError("Commenting on an issue requires both --repo <owner/name> and --issue <number>");
  }
  if (options.body === undefined && options.bodyFile === undefined) {
    throw parseError("Commenting on an issue requires --body <text> or --body-file <path>");
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw parseError("--body and --body-file are mutually exclusive; pass only one");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

export const LOOP_COMMENT_MARKER = "<!-- dev-loops:comment -->";
// Must equal RESULTS_COMMENT_HEADING in packages/core/src/loop/refinement-grill-state.mjs.
const GRILL_RESULTS_HEADING = "## 🔬 Grill / refinement results";

// A comment posted here is loop-owned, so the grill detector must not read it as a spec change.
// The marker goes first unless the first non-empty line already marks the comment.
// Relayed operator input is the exception: it stays unmarked so that the detector counts it.
export const firstLine = (body) => body.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";

export const isAlreadyMarked = (body) => {
  const first = firstLine(body);
  return first.startsWith("<!-- dev-loops:") || first === GRILL_RESULTS_HEADING;
};

function withLoopCommentMarker(body) {
  return isAlreadyMarked(body) ? body : `${LOOP_COMMENT_MARKER}\n${body}`;
}

// Attribution text for a reader. `resolveRuntimeHarness` defaults to `pi`, so Pi needs its own evidence.
function attributionLine(env) {
  const harness = resolveRuntimeHarness(env);
  const name = harness === "claude" ? "Claude Code"
    : harness === "codex" ? "Codex"
      : createPiAdapter({ env }).isInsidePi() ? "Pi" : null;
  return name ? `*Posted by ${name} through dev-loops*` : "*Posted through dev-loops*";
}

// One italic span that opens a signature; four or more leading spaces make it code.
const SIGNATURE_LINE = /^ {0,3}([*_])Posted (?:by|through) (?:(?!\1).)*\1[ \t\r]*$/;

// The command adds its own line, so the closing signature lines of the body go.
function withoutClosingSignatures(body) {
  const lines = body.split("\n");
  while (lines.length > 0 && (lines.at(-1).trim() === "" || SIGNATURE_LINE.test(lines.at(-1)))) lines.pop();
  return lines.join("\n");
}

// Post the comment via `gh issue comment`, then read its URL back from
// `gh issue comment` output. `gh issue comment` prints the new comment URL on
// success — capture it so callers don't need a follow-up read.
export async function commentIssue(options, { env = process.env, ghCommand = "gh", run = runChild } = {}) {
  // Resolve once here so the check sees the same text that is posted (stdin reads once).
  // The second check refuses a body that held only signature lines.
  const resolved = await resolveCommentBody({ body: withoutClosingSignatures(await resolveCommentBody(options)) });
  if (options.operatorInput && isAlreadyMarked(resolved)) {
    throw new Error("--operator-input refused: the first non-empty line is a dev-loops marker or the grill results heading, so the comment would stay uncounted. Remove that line and rerun.");
  }
  const body = options.operatorInput ? resolved : withLoopCommentMarker(resolved);
  // Appended last: detectors read the first line of a comment.
  return coreCommentIssue({ ...options, body: `${body.trimEnd()}\n\n${attributionLine(env)}`, bodyFile: undefined }, { env, ghCommand, run });
}

const GRILL_BOARD_BUDGET_MS = 20000;

// Best-effort board step after a grill results comment: a grill-clean issue of level P0 or P1
// moves to Next Up (added when missing) and lands by its priority label. A card in In Progress, Done
// or On hold (`queue.statusColumns.on_hold`) stays. Returns the failure text, or null when it succeeded or had nothing to do.
async function promoteGrillClean({ repo, issue, cwd: callerCwd, env, run: rawRun, budgetMs }) {
  // Board config lives at the repo root, whatever subdirectory the command runs from.
  const cwd = resolveRepoRoot(callerCwd);
  if (!loadBoardConfig(cwd).enabled) return null;
  // One deadline for the whole step: every gh child gets the time left, none starts after it
  // (the same bound claimLaneOnBoard sets in resolve-dev-loop-startup.mjs).
  const deadline = Date.now() + budgetMs;
  const run = (command, args, childEnv, stdinText, opts) => {
    if (Date.now() >= deadline) throw new Error(`board deadline of ${budgetMs} ms passed`);
    // The gh backoff sleep would outlast the deadline, so refuse every retry.
    const sleep = () => Promise.reject(new Error(`gh rate limit or transport failure: the backoff retry would end after the board deadline of ${budgetMs} ms`));
    return rawRun(command, args, childEnv, stdinText, { ...opts, sleep, timeoutMs: Math.max(1, deadline - Date.now()) });
  };
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(`no answer within ${budgetMs} ms`), budgetMs); });
  try {
    return await Promise.race([promoteGrillCleanSteps({ repo, issue, cwd, env, run }), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function promoteGrillCleanSteps({ repo, issue, cwd, env, run }) {
  try {
    const read = await run("gh", ["api", `repos/${repo}/issues/${issue}`, "--jq", "{pr: (.pull_request != null), labels: [.labels[].name]}"], env);
    if (read.code !== 0) throw new Error(read.stderr?.trim() || `gh exit code ${read.code}`);
    const { pr, labels } = JSON.parse(read.stdout);
    if (pr) return null;
    const priorities = resolvePriorities(readDevloopsSettings(cwd).priorities);
    if (!labels.some((label) => ["P0", "P1"].includes(labelToLevel(label, priorities)))) return null;
    const facts = await fetchSpecChangeFacts({ repo, number: issue, env, runChild: run });
    const grill = interpretRefinementGrillState(buildGrillFactsSnapshot({
      body: facts.body,
      comments: facts.comments,
      bodyLastEditedAt: facts.lastEditedAt,
      commentsTruncated: facts.commentsTruncated,
      resolveLinkedDoc: repoLinkedDocResolver(cwd),
    }));
    if (grill.state !== GRILL_STATE.GRILL_CLEAN) return null;
    const { columnNames } = loadStateColumnMap(cwd);
    const nextUp = columnNames[LOGICAL_COLUMN.NEXT_UP];
    const board = await enqueueBoardItem({ repo, itemNumber: issue, column: nextUp, cwd, env, runChild: run });
    if (!board.enqueued) return board.reason;
    // QUEUE-NEXT-UP-PRIORITY-ORDER: the add and the move place the card by its priority label.
    if (board.placement?.ok === false) return board.placement.reason;
    if (board.alreadyPresent && board.status !== nextUp) {
      if ([columnNames[LOGICAL_COLUMN.IN_PROGRESS], columnNames[LOGICAL_COLUMN.DONE], columnNames.on_hold ?? "On hold"].includes(board.status)) return null;
      const moved = await syncBoardStatus(repo, cwd, issue, nextUp, env, { runChild: run, log: () => {}, cwd, expectedColumn: board.status });
      if (moved.skipped) return moved.reason;
      if (moved.result?.placement?.ok === false) return moved.result.placement.reason;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(), ghCommand = "gh", run = runChild, boardBudgetMs = GRILL_BOARD_BUDGET_MS } = {},
) {
  let options;
  try {
    options = parseCommentIssueCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Reject a syntactically invalid --jq BEFORE the mutation below, so a
  // malformed filter can never post the comment then fail (BASE-JQ-OUTPUT-
  // GUARANTEE would otherwise catch it after the fact -> ok:false on a call
  // that already succeeded -> a caller retry double-posts).
  const jqSyntaxError = preflightJqFilter(options.jq, { stderr });
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const fieldsError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (fieldsError !== undefined) return fieldsError;
  let result;
  let body;
  try {
    body = await resolveCommentBody(options);
    // A grill results comment is a spec write. --operator-input with this heading is refused by commentIssue without a gh call.
    if (!options.operatorInput && firstLine(body) === GRILL_RESULTS_HEADING) {
      await assertIssuePromotable({ issueNumber: options.issue, repo: options.repo, env, runChild: (_gh, args) => run(ghCommand, args, env) });
    }
    result = await commentIssue({ ...options, body, bodyFile: undefined }, { env, ghCommand, run });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (firstLine(body) === GRILL_RESULTS_HEADING) {
    const failure = await promoteGrillClean({ repo: options.repo, issue: options.issue, cwd, env, run, budgetMs: boardBudgetMs });
    if (failure !== null) stderr.write(`board: grill-clean promotion failed: ${failure.replace(/\s+/gu, " ")}\n`);
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
