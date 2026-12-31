#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber, parseAllowedRefsCsv, runChild } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { assertIssuePromotable, commentIssue as coreCommentIssue, resolveCommentBody, viewIssue } from "@dev-loops/core/github/issue-ops";
import { createPiAdapter } from "@dev-loops/core/harness";
import { labelToLevel, loadDevLoopConfigStrict, resolvePriorities } from "@dev-loops/core/config";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { openBoard } from "@dev-loops/core/projects/projects-access";
import { resolveColumnRef } from "@dev-loops/core/projects/board-columns";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/harness-detect";
import { fetchSpecChangeFacts, interpretRefinementGrillState, GRILL_STATE } from "@dev-loops/core/loop/refinement-grill-state";
import { buildGrillFactsSnapshot } from "@dev-loops/core/loop/issue-refinement-artifact";
import { LOGICAL_COLUMN, loadBoardConfig, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { enqueueBoardItem } from "./create-pr.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { repoLinkedDocResolver } from "../loop/detect-issue-refinement-artifact.mts";
import {
  COMMAND_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  runCommandCli,
  type CommandContext,
  type CommandIo,
  type CommandShell,
  type OutputOptions,
} from "../lib/jq-output.mts";

interface CommentIssueOptions extends OutputOptions {
  help: boolean;
  repo?: string;
  issue?: number;
  body?: string;
  bodyFile?: string;
  allowedRefs: string[];
  standingAuthorization: boolean;
  operatorInput: boolean;
}

interface Seams {
  cwd?: string;
  boardBudgetMs?: number;
  run?: typeof runChild;
}

type CommentRequest = Partial<Pick<CommentIssueOptions, "repo" | "issue" | "body" | "bodyFile" | "allowedRefs" | "standingAuthorization" | "operatorInput">>;

// The fields of an `enqueueBoardItem` answer that the grill promotion reads.
interface BoardEnqueue {
  enqueued: boolean;
  reason?: string;
  placement?: { ok: boolean; reason?: string };
  alreadyPresent?: boolean;
  status?: string;
}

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
Refusal: a body with an operator-owned line (\`approve merge\`, \`approve light-track\`, \`approve release [gh-wire] v<version>\`,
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
  1  Argument error, ownership refusal, config load failure of a grill results comment or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  issue: { type: "string" },
  body: { type: "string" },
  "body-file": { type: "string" },
  "allowed-refs": { type: "string" },
  "standing-authorization": { type: "boolean", read: (value) => /^(?:true|1)$/iu.test(value.trim()) },
  "operator-input": { type: "boolean", read: () => { throw parseError("--operator-input takes no value"); } },
};

interface ParsedComment extends Omit<Partial<CommentIssueOptions>, "issue" | "allowedRefs"> {
  issue?: string;
  allowedRefs?: string;
}

export function parseCommentIssueCliArgs(argv: readonly string[]): CommentIssueOptions {
  const { issue, bodyFile, allowedRefs, help, repo, body, silent = false, jq, standingAuthorization = false, operatorInput = false, ...rest } =
    parseCommandArgs<ParsedComment>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: CommentIssueOptions = { help: false, repo: undefined, issue: undefined, body, bodyFile: undefined, allowedRefs: [], standingAuthorization, operatorInput, jq, silent, ...rest };
  if (help) return { ...options, help };
  options.repo = repo?.trim();
  if (issue !== undefined) options.issue = parseIssueNumber(issue, parseError);
  if (bodyFile !== undefined) {
    options.bodyFile = bodyFile.trim();
    if (options.bodyFile.length === 0) throw parseError("--body-file must be a non-empty path");
  }
  if (allowedRefs !== undefined) options.allowedRefs = parseAllowedRefsCsv(allowedRefs, "--allowed-refs", parseError);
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
// Must equal RESULTS_COMMENT_HEADING in packages/core/src/loop/refinement-grill-state.mts.
const GRILL_RESULTS_HEADING = "## 🔬 Grill / refinement results";

// A comment posted here is loop-owned, so the grill detector must not read it as a spec change.
// The marker goes first unless the first non-empty line already marks the comment.
// Relayed operator input is the exception: it stays unmarked so that the detector counts it.
export const firstLine = (body: string) => body.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";

export const isAlreadyMarked = (body: string) => {
  const first = firstLine(body);
  return first.startsWith("<!-- dev-loops:") || first === GRILL_RESULTS_HEADING;
};

function withLoopCommentMarker(body: string) {
  return isAlreadyMarked(body) ? body : `${LOOP_COMMENT_MARKER}\n${body}`;
}

// Attribution text for a reader. `resolveRuntimeHarness` defaults to `pi`, so Pi needs its own evidence.
function attributionLine(env: NodeJS.ProcessEnv) {
  const harness = resolveRuntimeHarness(env);
  const name = harness === "claude" ? "Claude Code"
    : harness === "codex" ? "Codex"
      : createPiAdapter({ env }).isInsidePi() ? "Pi" : null;
  return name ? `*Posted by ${name} through dev-loops*` : "*Posted through dev-loops*";
}

// Post the comment via `gh issue comment`, then read its URL back from
// `gh issue comment` output. `gh issue comment` prints the new comment URL on
// success — capture it so callers don't need a follow-up read.
export async function commentIssue(options: CommentRequest, { env = process.env, ghCommand = "gh", run = runChild }: { env?: NodeJS.ProcessEnv; ghCommand?: string; run?: typeof runChild } = {}) {
  // Resolve once here so the check sees the same text that is posted (stdin reads once).
  // `!`: the parser refuses a call without --body or --body-file.
  const resolved = (await resolveCommentBody(options))!;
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
async function promoteGrillClean({ repo, issue, cwd: callerCwd, env, run: rawRun, budgetMs }: { repo: string; issue: number; cwd: string; env: NodeJS.ProcessEnv; run: typeof runChild; budgetMs: number }): Promise<string | null | undefined> {
  // Board config lives at the repo root, whatever subdirectory the command runs from.
  const cwd = resolveRepoRoot(callerCwd);
  if (!loadBoardConfig(cwd).enabled) return null;
  // One deadline for the whole step: every gh child gets the time left, none starts after it
  // (the same bound claimLaneOnBoard sets in resolve-dev-loop-startup.mjs).
  const deadline = Date.now() + budgetMs;
  const run: typeof runChild = (command, args, childEnv, stdinText, opts) => {
    if (Date.now() >= deadline) throw new Error(`board deadline of ${budgetMs} ms passed`);
    // The gh backoff sleep would outlast the deadline, so refuse every retry.
    const sleep = () => Promise.reject(new Error(`gh rate limit or transport failure: the backoff retry would end after the board deadline of ${budgetMs} ms`));
    return rawRun(command, args, childEnv, stdinText, { ...opts, sleep, timeoutMs: Math.max(1, deadline - Date.now()) });
  };
  let timer;
  const expired = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`no answer within ${budgetMs} ms`), budgetMs); });
  // The same deadline for the board requests, which run without a child.
  const signal = AbortSignal.timeout(budgetMs);
  try {
    return await Promise.race([promoteGrillCleanSteps({ repo, issue, cwd, env, run, signal }), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function promoteGrillCleanSteps({ repo, issue, cwd, env, run, signal }: { repo: string; issue: number; cwd: string; env: NodeJS.ProcessEnv; run: typeof runChild; signal: AbortSignal }) {
  try {
    const client = await openBoard({ env, signal });
    // The wait between two retries does not end at the deadline, so the card read starts none.
    client.hook.before("request", (sent: any) => { sent.request = { ...sent.request, retries: 0 }; });
    const card = (await viewIssue({ repo, issue, fields: "labels,url" }, { env, client })).issue;
    // The number of a pull request reads that pull request.
    if (/\/pull\/\d+$/u.test(card.url)) return null;
    const labels: string[] = card.labels.map((label: { name: string }) => label.name);
    const priorities = resolvePriorities(readDevloopsSettings(cwd).priorities);
    if (!labels.some((label) => ["P0", "P1"].includes(labelToLevel(label, priorities) ?? ""))) return null;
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
    const board: BoardEnqueue = await enqueueBoardItem({ repo, itemNumber: issue, column: { logical: LOGICAL_COLUMN.NEXT_UP }, cwd, env, runChild: run, signal });
    if (!board.enqueued) return board.reason;
    // QUEUE-NEXT-UP-PRIORITY-ORDER: the add and the move place the card by its priority label.
    if (board.placement?.ok === false) return board.placement.reason;
    if (board.alreadyPresent && board.status !== nextUp) {
      // An active card stays, also under an old or default name of its column: the move resolves those.
      // `!`: a present card reports its Status.
      const { logical } = resolveColumnRef(board.status!, [], columnNames);
      if (logical === LOGICAL_COLUMN.IN_PROGRESS || logical === LOGICAL_COLUMN.DONE || board.status === (columnNames.on_hold ?? "On hold")) return null;
      const moved = await syncBoardStatus(repo, cwd, issue, { logical: LOGICAL_COLUMN.NEXT_UP }, env, { runChild: run, log: () => {}, cwd, expectedColumn: board.status, signal });
      if (moved.skipped) return moved.reason;
      if (moved.result?.placement?.ok === false) return moved.result.placement.reason;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function postAndPromote(options: CommentIssueOptions, { env, ghCommand, run = runChild, stderr, cwd = process.cwd(), boardBudgetMs = GRILL_BOARD_BUDGET_MS }: CommandContext & Seams) {
  // `!`: the parser requires the body source, --repo and --issue.
  const body = (await resolveCommentBody(options))!;
  const repo = options.repo!;
  const issue = options.issue!;
  // A grill results comment is a spec write. --operator-input with this heading is refused by commentIssue without a gh call.
  if (!options.operatorInput && firstLine(body) === GRILL_RESULTS_HEADING) {
    // The board step after the post reads the settings, so a broken file refuses first. A comment
    // with no grill results reads none: it is how a lane reports the broken file.
    await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(cwd) });
    await assertIssuePromotable({ issueNumber: issue, repo, env, runChild: (_gh: string, args: string[]) => run(ghCommand, args, env) });
  }
  const result = await commentIssue({ ...options, body, bodyFile: undefined }, { env, ghCommand, run });
  if (firstLine(body) === GRILL_RESULTS_HEADING) {
    const failure = await promoteGrillClean({ repo, issue, cwd, env, run, budgetMs: boardBudgetMs });
    if (failure !== null) stderr.write(`board: grill-clean promotion failed: ${failure?.replace(/\s+/gu, " ")}\n`);
  }
  return result;
}

const SHELL: CommandShell<CommentIssueOptions, unknown, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCommentIssueCliArgs,
  operate: postAndPromote,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
