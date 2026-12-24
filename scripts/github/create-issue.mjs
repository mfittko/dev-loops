#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue, runChild, shellQuote } from "../_cli-primitives.mjs";
import { detectRepoSlug, parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { createIssue as coreCreateIssue, listIssues } from "@dev-loops/core/github/issue-ops";
import { assertLabelsAllowed, loadLabelAllowlist } from "@dev-loops/core/config";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { enqueueBoardItem } from "./create-pr.mjs";
import { parseArgs } from "node:util";
import {
  JQ_OUTPUT_PARSE_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  emitResult,
  matchJqOutputToken,
  preflightFieldsSpec,
  preflightJqFilter,
} from "../lib/jq-output.mjs";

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
const parseError = buildParseError(USAGE);
// Matches the common stdin-device path spellings — /dev/stdin, /dev/fd/N,
// and /proc/self/fd/N (the bare "-" is rejected separately below).
const STDIN_DEVICE_PATH_PATTERN = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/u;

export function parseCreateIssueCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      milestone: { type: "string" },
      label: { type: "string", multiple: true },
      assignee: { type: "string", multiple: true },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    title: undefined,
    body: undefined,
    bodyFile: undefined,
    milestone: undefined,
    labels: [],
    assignees: [],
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
      continue;
    }
    if (token.name === "milestone") {
      const m = requireTokenValue(token, parseError).trim();
      if (m.length === 0) throw parseError("--milestone must be a non-empty milestone name");
      options.milestone = m;
      continue;
    }
    if (token.name === "label") {
      const l = requireTokenValue(token, parseError).trim();
      if (l.length === 0) throw parseError("--label must be a non-empty label");
      options.labels.push(l);
      continue;
    }
    if (token.name === "assignee") {
      const u = requireTokenValue(token, parseError).trim();
      if (u.length === 0) throw parseError("--assignee must be a non-empty login");
      options.assignees.push(u);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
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

export async function createIssue(options, { env = process.env, ghCommand = "gh", run = runChild, cwd = process.cwd(), loadAllowlist = () => loadLabelAllowlist({ repoRoot: resolveRepoRoot(cwd) }) } = {}) {
  // Refuse a label outside workflow.labelAllowlist before any gh call (docs/decisions/3796-label-allowlist.md).
  if ((options.labels ?? []).length > 0) assertLabelsAllowed(options.labels, await loadAllowlist());
  return coreCreateIssue(options, { env, ghCommand, run });
}

function titleTokens(title) {
  const subject = title.toLowerCase().trim().replace(/^[a-z]+(?:\([^)]*\))?!?:/, "");
  return new Set(subject.split(/[^a-z0-9]+/).filter((token) => token.length >= 4 && /[a-z]/.test(token)));
}

// Open issues whose title tokens overlap the new title (Jaccard >= 0.5), best first.
function duplicateCandidates(title, issues) {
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

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run = runChild, cwd = process.cwd(), detectOriginSlug = detectRepoSlug, loadAllowlist } = {},
) {
  let options;
  try {
    options = parseCreateIssueCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Reject a syntactically invalid --jq BEFORE the mutation below, so a
  // malformed filter can never create the issue then fail (BASE-JQ-OUTPUT-
  // GUARANTEE would otherwise catch it after the fact -> ok:false on a call
  // that already succeeded -> a caller retry double-creates).
  const jqSyntaxError = preflightJqFilter(options.jq, { stderr });
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const fieldsError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (fieldsError !== undefined) return fieldsError;
  let result;
  try {
    result = await createIssue(options, { env, ghCommand, run, cwd, loadAllowlist });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }

  const issueNumber = Number.isInteger(result.issueNumber) ? result.issueNumber : null;
  // Advisory and fail-open: the issue already exists, so nothing here may fail the run.
  let duplicateCheck;
  try {
    // Bounded so a hanging list call cannot delay the result of an issue that already exists.
    const deadline = Date.now() + 15_000;
    const boundedRun = async (c, a, e) => {
      const listed = await run(c, a, e, undefined, { remainingMs: () => deadline - Date.now() });
      if (listed.timedOut) throw new Error("gh issue list failed: timed out after 15s");
      return listed;
    };
    const { issues } = await listIssues({ repo: options.repo, state: "open", limit: 500 }, { env, ghCommand, run: boundedRun });
    const others = issues.filter((issue) => issue.number !== issueNumber);
    duplicateCheck = { ok: true, candidates: duplicateCandidates(options.title, others) };
    if (duplicateCheck.candidates.length > 0) {
      const list = duplicateCheck.candidates.map((c) => `#${c.number} ${JSON.stringify(c.title)}`).join(", ");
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
  const board = originSlug !== null && !repoSlugEquals(originSlug, options.repo)
    ? { enqueued: false, reason: "cross-repo" }
    : await enqueueBoardItem({
      repo: options.repo,
      itemNumber: issueNumber,
      column: "Backlog",
      cwd,
      env,
      runChild: run,
    });
  if (!board.enqueued) {
    stderr.write(`[create-issue] Board note: issue not enqueued (${board.reason}).\n`);
  }
  return emitResult({ ...result, duplicateCheck, board }, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
