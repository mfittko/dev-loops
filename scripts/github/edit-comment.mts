#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { updateIssueComment } from "@dev-loops/core/github/issue-ops";
// The read takes only the marker line of the comment and shows no text of it.
import { createGitHubClient, getIssueComment } from "@dev-loops/core/github/rest-reads";
import { parsePositiveInteger, parseAllowedRefsCsv, resolveBodyOrFile, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { LOOP_COMMENT_MARKER, firstLine, isAlreadyMarked } from "./comment-issue.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage: edit-comment.mjs --repo <owner/name> --comment-id <number> (--body <text> | --body-file <path>)
Update an existing issue or PR comment's body by comment id. Thin wrapper over
PATCH \`.../issues/comments/{id}\` — issue comments and PR issue-comments
share this one REST endpoint, so this single wrapper covers both. Use this instead
of an agent-level raw API PATCH so the loop's internal-tooling record stays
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
Refusal: a body with an operator-owned line (\`approve merge\`, \`approve light-track\`, \`approve release [gh-wire] v<version>\`,
\`adr-tripwire:allow\`, or a Copilot \`operator\` marker without the flag) is refused with
OPERATOR-OWNED-LINE, exit 1, no GitHub write. \`--allowed-refs\` never clears it. The human posts the line.
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "commentId": 123, "commentUrl": "https://github.com/owner/repo/issues/17#issuecomment-123" }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, unreadable body file, refused body (empty, \`null\`, issue/PR id or operator-owned line) or gh failure
  2  Wrong --jq or --fields selector`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

// The accepted forms of a set flag: bare, `true` and `1`.
const isTrue = (value: string) => /^(?:true|1)$/iu.test(value.trim());

interface EditTarget {
  repo: string;
  commentId: number;
  body?: string;
  bodyFile?: string;
  allowedRefs?: string[];
  standingAuthorization?: boolean;
  allowEmptyBody?: boolean;
}

type EditOptions = OutputOptions & EditTarget & { allowedRefs: string[]; standingAuthorization: boolean; allowEmptyBody: boolean };

type EditArgs = OutputOptions & { repo?: string; commentId?: string; body?: string; bodyFile?: string; allowedRefs?: string; standingAuthorization?: boolean; allowEmptyBody?: boolean };

export function parseEditCommentCliArgs(argv: string[]): EditOptions {
  const args = parseCommandArgs<EditArgs>(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    "comment-id": { type: "string" },
    body: { type: "string" },
    "body-file": { type: "string" },
    "allowed-refs": { type: "string" },
    "standing-authorization": { type: "boolean", read: isTrue },
    "allow-empty-body": { type: "boolean", read: isTrue },
  }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: EditOptions = {
    help: args.help === true,
    repo: "",
    commentId: 0,
    body: args.body,
    bodyFile: args.bodyFile?.trim(),
    allowedRefs: [],
    standingAuthorization: args.standingAuthorization === true,
    allowEmptyBody: args.allowEmptyBody === true,
    jq: args.jq,
    silent: args.silent === true,
    fields: args.fields,
  };
  if (options.help) return options;
  const repo = args.repo?.trim();
  const commentId = args.commentId === undefined ? undefined : parsePositiveInteger(args.commentId, "--comment-id", parseError);
  if (options.bodyFile === "") {
    throw parseError("--body-file must be a non-empty path");
  }
  if (args.allowedRefs !== undefined) options.allowedRefs = parseAllowedRefsCsv(args.allowedRefs, "--allowed-refs", parseError);
  if (repo === undefined || commentId === undefined) {
    throw parseError("Editing a comment requires both --repo <owner/name> and --comment-id <number>");
  }
  if (options.body === undefined && options.bodyFile === undefined) {
    throw parseError("Editing a comment requires --body <text> or --body-file <path>");
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw parseError("--body and --body-file are mutually exclusive; pass only one");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return { ...options, repo, commentId };
}

async function resolveBody(options: EditTarget) {
  if (options.bodyFile === undefined && !options.body?.trim()) {
    throw new Error("--body must not be empty");
  }
  // allowStdin: `--body-file -` reads stdin (fd 0), mirroring edit-issue.mjs.
  // `!`: the guard above leaves a body or a body file, so the body is a string.
  return (await resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody }))!;
}

// Update the comment via PATCH `.../issues/comments/{id}`. Issue
// comments and PR issue-comments both live under /issues/comments/{id}, so this
// single call covers editing either kind without needing to know which one it is.
export async function editComment(options: EditTarget, { env = process.env, ghCommand = "gh", run = runChild }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string } = {}) {
  const body = await resolveBody(options);
  // ISSUE/PR-ID GUARD (#1731): a modified comment body must never carry a raw
  // issue/PR id (fail-closed unless explicitly allowlisted), mirroring
  // commentIssue in issue-ops.mts. `allowedRefs` is the ONLY sanctioned escape
  // for a deliberate cross-reference, threaded from the --allowed-refs option.
  // The same guard refuses operator-owned lines (OPERATOR-OWNED-LINE).
  guardCommentBodyNoIssuePrIds(body, { ref: "edited comment body", allowedRefs: options.allowedRefs, standingAuthorization: options.standingAuthorization === true });
  // A loop-owned comment keeps its marker: without it the grill detector reads the edit as a spec change.
  const { owner, name } = parseRepoSlug(options.repo);
  const client = await createGitHubClient({ env });
  const current = await getIssueComment(client, { owner, repo: name, commentId: options.commentId }).catch((error: Error) => {
    throw new Error(`gh api GET issues/comments failed: ${error.message}`);
  });
  const currentBody = current?.body;
  if (typeof currentBody !== "string") {
    throw new Error(`gh api GET issues/comments did not return a comment body (got: ${JSON.stringify(current)})`);
  }
  const keepMarker = firstLine(currentBody) === LOOP_COMMENT_MARKER && !isAlreadyMarked(body);
  return updateIssueComment(
    { repo: options.repo, commentId: options.commentId, body: keepMarker ? `${LOOP_COMMENT_MARKER}\n${body}` : body },
    { env, ghCommand, run },
  );
}

interface Seams {
  run?: typeof runChild;
}

const SHELL: CommandShell<EditOptions, Awaited<ReturnType<typeof editComment>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseEditCommentCliArgs,
  operate: (options, { env, ghCommand, run }) => editComment(options, { env, ghCommand, run }),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
