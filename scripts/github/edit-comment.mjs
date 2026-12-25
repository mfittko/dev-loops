#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mjs";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { parsePositiveInteger, parseAllowedRefsCsv, requireTokenValue, resolveBodyOrFile, runChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseArgs } from "node:util";
import { LOOP_COMMENT_MARKER, firstLine, isAlreadyMarked } from "./comment-issue.mjs";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";

const USAGE = `Usage: edit-comment.mjs --repo <owner/name> --comment-id <number> (--body <text> | --body-file <path>)
Update an existing issue or PR comment's body by comment id. Thin wrapper over
\`gh api -X PATCH .../issues/comments/{id}\` — issue comments and PR issue-comments
share this one REST endpoint, so this single wrapper covers both. Use this instead
of an agent-level raw \`gh api\` PATCH so the loop's internal-tooling record stays
clean (sibling: comment-issue.mjs creates a comment; this edits one in place).
The tool reads the comment first. A comment that opens with the loop comment marker keeps
it on the first line when the new body opens with no dev-loops marker.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --comment-id <number>         Id of the comment to update (from a prior
                                comment-issue.mjs result, or the comment URL's
                                #issuecomment-<id> suffix)
  --body <text>                 New comment body as a single argument
  --body-file <path>            Read the new body from a file (preserves
                                newlines; alternative to --body; - reads stdin)
Optional:
  --allowed-refs <csv>          Comma-separated numeric issue/PR ids to allow as
                                deliberate cross-references in the body (the
                                no-ids-in-comments guard refuses any other #<digits>)
  --allow-empty-body            Allow a --body or --body-file that is only \`null\`, or an empty --body-file.
  --standing-authorization      Assert a recorded standing operator authorization. Clears
                                only the Copilot body-disposition \`operator\` marker.
                                Accepted forms: bare, =true, =1. Any other value keeps the refusal.
Refusal: a body with an operator-owned line (\`approve merge\`, \`approve light-track\`, \`approve release v<version>\`,
\`adr-tripwire:allow\`, or a Copilot \`operator\` marker without the flag) is refused with
OPERATOR-OWNED-LINE, exit 1, no GitHub write. \`--allowed-refs\` never clears it. The human posts the line.
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "commentId": 123, "commentUrl": "https://github.com/owner/repo/issues/17#issuecomment-123" }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();
const parseError = buildParseError(USAGE);

export function parseEditCommentCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      "comment-id": { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      "allowed-refs": { type: "string" },
      "standing-authorization": { type: "boolean" },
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
    commentId: undefined,
    body: undefined,
    bodyFile: undefined,
    allowedRefs: [],
    standingAuthorization: false,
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
    if (token.name === "comment-id") {
      options.commentId = parsePositiveInteger(requireTokenValue(token, parseError), "--comment-id", parseError);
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
    if (token.name === "allow-empty-body") {
      options.allowEmptyBody = token.value === undefined || /^(?:true|1)$/iu.test(String(token.value).trim());
      continue;
    }
    if (token.name === "standing-authorization") {
      options.standingAuthorization = token.value === undefined || /^(?:true|1)$/iu.test(String(token.value).trim());
      continue;
    }
    if (token.name === "allowed-refs") {
      options.allowedRefs = parseAllowedRefsCsv(requireTokenValue(token, parseError), "--allowed-refs", parseError);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.commentId === undefined) {
    throw parseError("Editing a comment requires both --repo <owner/name> and --comment-id <number>");
  }
  if (options.body === undefined && options.bodyFile === undefined) {
    throw parseError("Editing a comment requires --body <text> or --body-file <path>");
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

async function resolveBody(options) {
  if (options.bodyFile === undefined && options.body.trim().length === 0) {
    throw new Error("--body must not be empty");
  }
  // allowStdin: `--body-file -` reads stdin (fd 0), mirroring edit-issue.mjs.
  return resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody });
}

// Update the comment via `gh api -X PATCH .../issues/comments/{id}`. Issue
// comments and PR issue-comments both live under /issues/comments/{id}, so this
// single call covers editing either kind without needing to know which one it is.
export async function editComment(options, { env = process.env, ghCommand = "gh", run = runChild } = {}) {
  const body = await resolveBody(options);
  // ISSUE/PR-ID GUARD (#1731): a modified comment body must never carry a raw
  // issue/PR id (fail-closed unless explicitly allowlisted), mirroring
  // commentIssue in issue-ops.mjs. `allowedRefs` is the ONLY sanctioned escape
  // for a deliberate cross-reference, threaded from the --allowed-refs option.
  // The same guard refuses operator-owned lines (OPERATOR-OWNED-LINE).
  guardCommentBodyNoIssuePrIds(body, { ref: "edited comment body", allowedRefs: options.allowedRefs, standingAuthorization: options.standingAuthorization === true });
  const endpoint = `repos/${options.repo}/issues/comments/${options.commentId}`;
  // A loop-owned comment keeps its marker: without it the grill detector reads the edit as a spec change.
  const current = await run(ghCommand, ["api", endpoint], env);
  if (current.code !== 0) {
    throw new Error(`gh api GET issues/comments failed: ${current.stderr.trim() || `exit code ${current.code}`}`);
  }
  const currentBody = parseJsonText(current.stdout)?.body;
  if (typeof currentBody !== "string") {
    throw new Error(`gh api GET issues/comments did not return a comment body (got: ${current.stdout.trim() || "<empty>"})`);
  }
  const keepMarker = firstLine(currentBody) === LOOP_COMMENT_MARKER
    && !isAlreadyMarked(body);
  const result = await run(
    ghCommand,
    ["api", "-X", "PATCH", endpoint, "-f", `body=${keepMarker ? `${LOOP_COMMENT_MARKER}\n${body}` : body}`],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh api PATCH issues/comments failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout);
  const commentUrl = typeof payload?.html_url === "string" && payload.html_url.trim().length > 0
    ? payload.html_url.trim()
    : null;
  if (commentUrl === null) {
    throw new Error(`gh api PATCH did not return a comment html_url (got: ${result.stdout.trim() || "<empty>"})`);
  }
  return { ok: true, repo: options.repo, commentId: options.commentId, commentUrl };
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run = runChild } = {},
) {
  let options;
  try {
    options = parseEditCommentCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr }) ?? preflightJqFilter(options.jq, { stderr });
  if (outputError !== undefined) return outputError;
  let result;
  try {
    result = await editComment(options, { env, ghCommand, run });
  } catch (error) {
    stderr.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    return 1;
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
