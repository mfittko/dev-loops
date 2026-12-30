#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, runChild, shellQuote } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { detectRepoSlug, parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { assertWritableBody, createIssue as coreCreateIssue, listIssues, NO_OVERRIDE_BODY_REMEDY } from "@dev-loops/core/github/issue-ops";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { assertLabelsAllowed, loadLabelAllowlist } from "@dev-loops/core/config/label-allowlist";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { enqueueBoardItem } from "./create-pr.mts";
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

interface CreateIssueOptions extends OutputOptions {
  help: boolean;
  repo?: string;
  title?: string;
  body?: string;
  bodyFile?: string;
  milestone?: string;
  labels: string[];
  assignees: string[];
}

interface Seams {
  cwd?: string;
  detectOriginSlug?: typeof detectRepoSlug;
  loadAllowlist?: () => Promise<readonly string[]>;
  run?: typeof runChild;
}

type NewIssue = Pick<CreateIssueOptions, "repo" | "title" | "body" | "bodyFile" | "milestone" | "labels" | "assignees">;
interface IssueTitle {
  number: number;
  title: string;
}

const USAGE = `Usage: create-issue.mjs --repo <owner/name> --title <t> (--body <b> | --body-file <path>) [--milestone <m>] [--label <l>...] [--assignee <u>...]
Create an issue. Thin wrapper over \`gh issue create\` — use this instead of an
agent-level raw \`gh issue create\` so the loop's internal-tooling record stays
clean (siblings: edit-issue.mjs, comment-issue.mjs).
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --title <t>                   Issue title
Body (exactly one):
  --body <b>                    Issue body as a single argument
  --body-file <path>            Read the body from a real file (stdin is not supported: "-",
                                /dev/stdin, /dev/fd/N and /proc/self/fd/N are all rejected;
                                the resolved body must also be non-empty/non-whitespace)
Optional:
  --milestone <m>               Milestone to set
  --label <l>                   Label to add (repeatable); must be listed in
                                workflow.labelAllowlist in .devloops
  --assignee <u>                Assignee login to add (repeatable)
Output (stdout, JSON):
  { "ok": true, "issueNumber": 42, "url": "https://github.com/owner/repo/issues/42",
    "duplicateCheck": { "ok": true, "candidates": [{ "number": 7, "title": "..." }] } }
  duplicateCheck lists up to 5 open issues with a similar title (advisory). When the
  list call fails it is { "ok": false, "reason": "...", "recovery": "..." } and the exit
  code stays 0; recovery names the list command for the skipped comparison.
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, label allowlist refusal, config load failure or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
// Matches the common stdin-device path spellings — /dev/stdin, /dev/fd/N,
// and /proc/self/fd/N (the bare "-" is rejected separately below).
const STDIN_DEVICE_PATH_PATTERN = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/u;

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  title: { type: "string" },
  body: { type: "string" },
  "body-file": { type: "string" },
  milestone: { type: "string" },
  label: { type: "string", multiple: true },
  assignee: { type: "string", multiple: true },
};

// The trimmed value of an option that must name something.
function named(value: string, flag: string, noun: string) {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw parseError(`${flag} must be a non-empty ${noun}`);
  return trimmed;
}

export function parseCreateIssueCliArgs(argv: readonly string[]): CreateIssueOptions {
  const { repo, title, body, bodyFile, milestone, label = [], assignee = [], help, silent = false, jq, ...rest } =
    parseCommandArgs<Partial<CreateIssueOptions> & { label?: string[]; assignee?: string[] }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: CreateIssueOptions = { help: false, repo: undefined, title: undefined, body: undefined, bodyFile: undefined, milestone: undefined, labels: [], assignees: [], jq, silent, ...rest };
  if (help) return { ...options, help };
  options.repo = repo?.trim();
  if (title !== undefined) {
    if (title.trim().length === 0) throw parseError("--title must not be empty or whitespace-only");
    options.title = title;
  }
  if (body !== undefined) {
    if (body.trim().length === 0) throw parseError("--body must not be empty or whitespace-only");
    options.body = body;
  }
  if (bodyFile !== undefined) {
    const rawPath = named(bodyFile, "--body-file", "path");
    // gh is spawned with stdin ignored, so `--body-file -` (or any other stdin
    // device path) would read as empty and silently create a bodyless issue;
    // reject the known stdin traps fail-closed with an actionable message. The
    // real guard is the empty-body check in core createIssue() (any other
    // unreadable/racy source still fails closed there), this just gives a
    // clearer error for the specific stdin trap.
    if (rawPath === "-" || STDIN_DEVICE_PATH_PATTERN.test(rawPath)) {
      throw parseError(`--body-file '${rawPath}' (stdin) is not supported; use --body or a real file path`);
    }
    options.bodyFile = rawPath;
  }
  if (milestone !== undefined) options.milestone = named(milestone, "--milestone", "milestone name");
  options.labels = label.map((l) => named(l, "--label", "label"));
  options.assignees = assignee.map((u) => named(u, "--assignee", "login"));
  if (options.repo === undefined || options.title === undefined) {
    throw parseError("Creating an issue requires both --repo <owner/name> and --title <t>");
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw parseError("--body and --body-file are mutually exclusive; pass exactly one");
  }
  if (options.body === undefined && options.bodyFile === undefined) {
    throw parseError("Creating an issue requires exactly one of --body <b> or --body-file <path>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

export async function createIssue(options: NewIssue, { env = process.env, ghCommand = "gh", run = runChild, cwd = process.cwd(), loadAllowlist = () => loadLabelAllowlist({ repoRoot: resolveRepoRoot(cwd) }) }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string } = {}) {
  // Refuse a label outside workflow.labelAllowlist before any gh call (docs/decisions/3796-label-allowlist.md).
  if ((options.labels ?? []).length > 0) assertLabelsAllowed(options.labels, await loadAllowlist());
  const body = options.bodyFile === undefined ? options.body : await readBodyFile(options.bodyFile);
  return coreCreateIssue({ ...options, body, bodyFile: undefined }, { env, ghCommand, run });
}

// The text of --body-file. The literal stdin paths are refused by the parser; a symlink to one of those
// devices (or to /dev/null, a FIFO, etc.) passes it, so only a path that resolves to a regular file is read.
async function readBodyFile(path: string) {
  if (!statSync(path).isFile()) throw new Error(`--body-file must be a regular file: ${path}`);
  const body = await readFile(path, "utf8");
  if (body.trim().length === 0) throw new Error(`issue body resolved empty from --body-file ${path} — refusing to create a bodyless issue`);
  assertWritableBody(body, `--body-file ${path}`, false, NO_OVERRIDE_BODY_REMEDY);
  return body;
}

function titleTokens(title: string) {
  const subject = title.toLowerCase().trim().replace(/^[a-z]+(?:\([^)]*\))?!?:/, "");
  return new Set(subject.split(/[^a-z0-9]+/).filter((token) => token.length >= 4 && /[a-z]/.test(token)));
}

// Open issues whose title tokens overlap the new title (Jaccard >= 0.5), best first.
function duplicateCandidates(title: string, issues: IssueTitle[]) {
  const wanted = titleTokens(title);
  return issues
    .map((issue) => {
      const tokens = titleTokens(issue.title);
      const shared = [...wanted].filter((token) => tokens.has(token)).length;
      const overlap = shared === 0 ? 0 : shared / (wanted.size + tokens.size - shared);
      return { number: issue.number, title: issue.title, overlap };
    })
    .filter((candidate) => candidate.overlap >= 0.5)
    .sort((a, b) => b.overlap - a.overlap || a.number - b.number)
    .slice(0, 5)
    .map(({ number, title }) => ({ number, title }));
}

async function createAndReport(options: CreateIssueOptions, { env, ghCommand, run = runChild, stderr, cwd = process.cwd(), detectOriginSlug = detectRepoSlug, loadAllowlist }: CommandContext & Seams) {
  const result = await createIssue(options, { env, ghCommand, run, cwd, loadAllowlist });

  const issueNumber = Number.isInteger(result.issueNumber) ? result.issueNumber : null;
  // Advisory and fail-open: the issue already exists, so nothing here may fail the run.
  let duplicateCheck: { ok: boolean; candidates?: IssueTitle[]; reason?: string; recovery?: string };
  // `!`: the parser requires --repo and --title.
  const repo = options.repo!;
  try {
    // Bounded so a hanging list call cannot delay the result of an issue that already exists.
    const signal = AbortSignal.timeout(15_000);
    const { issues } = await listIssues({ repo, state: "open", limit: 500 }, { env, signal }).catch((error) => {
      throw signal.aborted ? new Error("issue list timed out after 15s") : error;
    });
    const others = (issues as IssueTitle[]).filter((issue) => issue.number !== issueNumber);
    const candidates = duplicateCandidates(options.title!, others);
    duplicateCheck = { ok: true, candidates };
    if (candidates.length > 0) {
      const list = candidates.map((c) =>`#${c.number} ${JSON.stringify(c.title)}`).join(", ");
      stderr.write(`[create-issue] Possible duplicate of ${list}. Review them; when one with a lower number covers the same problem, close the new issue with edit-issue.mjs --state closed --reason not_planned and comment the link.\n`);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const recovery = `Run \`dev-loops-run --repo-root ${shellQuote(resolveRepoRoot(cwd))} scripts/github/list-issues.mjs --repo ${shellQuote(options.repo)} --state open --limit 500\` and compare its titles with the new issue's title.`;
    duplicateCheck = { ok: false, reason, recovery };
    stderr.write(`[create-issue] Duplicate check skipped: ${reason.replace(/\s+/g, " ").trim()}\n`);
  }

  // QUEUE-BOARD-LINKED: idempotent, fail-open board add to Backlog so a newly
  // created issue lands on the board (a guard at every entry point, not one).
  // Fail-open by design (non-goal): a board outage must never block issue
  // creation, so an enqueue failure is reported, not fatal.
  // The board belongs to the current checkout's repository: an issue created in
  // another repository must not land on it.
  const originSlug = detectOriginSlug(cwd);
  const board = originSlug !== null && !repoSlugEquals(originSlug, repo)
    ? { enqueued: false, reason: "cross-repo" }
    : await enqueueBoardItem({
      repo,
      itemNumber: issueNumber,
      column: "Backlog",
      cwd,
      env,
      runChild: run,
      signal: undefined,
    });
  if (!board.enqueued) {
    stderr.write(`[create-issue] Board note: issue not enqueued (${board.reason}).\n`);
  }
  return { ...result, duplicateCheck, board };
}

const SHELL: CommandShell<CreateIssueOptions, unknown, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCreateIssueCliArgs,
  operate: createAndReport,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
