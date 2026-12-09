#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { assertGhSuccess, booleanFlagValue, parsePrNumber, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { commentIssue } from "@dev-loops/core/github/issue-ops";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import {
  JQ_OUTPUT_PARSE_OPTIONS,
  JQ_OUTPUT_ERROR_ENVELOPE,
  JQ_OUTPUT_USAGE,
  emitResult,
  matchJqOutputToken,
  preflightFieldsSpec,
  preflightJqFilter,
} from "../lib/jq-output.mjs";

const REASONS = ["superseded", "replaced", "abandoned"];

const USAGE = `Usage: close-pr.mjs --repo <owner/name> --pr <n> --reason superseded|replaced|abandoned [--comment-file <path>] [--delete-branch]
       close-pr.mjs --repo <owner/name> --pr <n> --reopen
Close an open PR with one guarded comment, or undo a wrong close. Orchestrator-owned: a spawned
dev-loop subagent never runs it. Raw \`gh pr close\` and \`gh pr reopen\` are not the sanctioned path.
Close:
  Reads the PR state first and refuses a merged or already closed PR (no comment, no close).
  Posts \`Closing as <reason>.\` (plus a blank line and the --comment-file content) through the
  comment-issue guards (bare id guard, operator-owned lines), then runs \`gh pr close\`.
  A comment file names a replacing PR as \`PR <n>\`; a bare hash reference is refused.
  --delete-branch deletes the head branch only when it is in the same repo, is not the default
  branch and backs no other open PR as head or base. Otherwise the PR closes, the branch stays
  and branchKeptReason says why (fork_head, default_branch, other_open_pr).
Reopen (undo of a wrong close only):
  Refuses unless the PR is closed, not merged, its last closed event was made by the
  authenticated viewer and its head branch still exists. Exclusive with --reason,
  --comment-file and --delete-branch. Reopening to retrigger CI or gate-evidence is not a use;
  run reconcile-gate-evidence-status.mjs instead.
Output (stdout, JSON):
  { "ok": true, "repo": "owner/repo", "pr": 17, "action": "closed", "reason": "superseded", "commentUrl": "https://...", "branchDeleted": false, "branchKeptReason": null }
Error output (stderr, JSON):
  ${JQ_OUTPUT_ERROR_ENVELOPE}
  A refusal also carries a "reason": pr_not_found, not_closed, closed_by_other, head_branch_missing,
  pr_merged, pr_already_closed, comment_file_unreadable, comment_file_empty, comment_refused or
  branch_delete_failed. A gh failure carries no reason.
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, refusal or gh failure
  2  Invalid --jq filter`.trim();
const parseError = buildParseError(USAGE);

const PR_QUERY = "query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequest(number:$number){state isCrossRepository headRef{name} timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{actor{login}}}}}}}";
const OTHER_PRS_QUERY = "query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){asHead:pullRequests(states:OPEN,headRefName:$branch,first:1){totalCount} asBase:pullRequests(states:OPEN,baseRefName:$branch,first:1){totalCount} parent{upstream:pullRequests(states:OPEN,headRefName:$branch,first:1){totalCount}}}}";
const DEFAULT_RECOVERY = "Read the PR with scripts/github/view-pr.mjs before retrying; an earlier write step may already have landed.";

const refusal = (reason, message, recovery) => Object.assign(new Error(message), { reason, recovery });

export function parseClosePrCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      reason: { type: "string" },
      "comment-file": { type: "string" },
      "delete-branch": { type: "boolean" },
      reopen: { type: "boolean" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = { help: false, repo: undefined, pr: undefined, reason: undefined, commentFile: undefined, deleteBranch: false, reopen: false, jq: undefined, silent: false };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") options.repo = requireTokenValue(token, parseError).trim();
    else if (token.name === "pr") options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
    else if (token.name === "reason") options.reason = requireTokenValue(token, parseError);
    else if (token.name === "comment-file") options.commentFile = requireTokenValue(token, parseError);
    else if (token.name === "delete-branch") options.deleteBranch = booleanFlagValue(token.value);
    else if (token.name === "reopen") options.reopen = booleanFlagValue(token.value);
    else if (!matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const fail = (message, recovery) => Object.assign(parseError(message), { recovery });
  if (options.repo === undefined || options.pr === undefined) {
    throw fail("Closing a PR requires both --repo <owner/name> and --pr <number>", "Rerun with --repo <owner/name> --pr <number>.");
  }
  if (options.reopen) {
    if (options.reason !== undefined || options.commentFile !== undefined || options.deleteBranch) {
      throw fail("--reopen cannot combine with --reason, --comment-file or --delete-branch", "Rerun with only --repo, --pr and --reopen.");
    }
  } else if (!REASONS.includes(options.reason)) {
    throw fail(`--reason must be one of ${REASONS.join(", ")}`, `Rerun with --reason ${REASONS.join("|")}.`);
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw fail(error instanceof Error ? error.message : String(error), "Rerun with --repo <owner/name>.");
  }
  return options;
}

async function graphql(query, vars, { env, ghCommand, run }) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(vars)) args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
  const result = await run(ghCommand, args, env);
  assertGhSuccess(result, "gh api graphql");
  return JSON.parse(result.stdout).data;
}

// Why the head branch must stay, or null when it is safe to delete.
async function branchKeepReason(pr, defaultBranch, { owner, name }, ctx) {
  if (pr.isCrossRepository) return "fork_head";
  if (pr.headRef.name === defaultBranch) return "default_branch";
  const data = await graphql(OTHER_PRS_QUERY, { owner, name, branch: pr.headRef.name }, ctx);
  const { asHead, asBase, parent } = data.repository;
  // A fork's parent can hold an open PR from this head ref; the name match is conservative (keeps on any same-named head).
  return asHead.totalCount + asBase.totalCount + (parent?.upstream?.totalCount ?? 0) > 0 ? "other_open_pr" : null;
}

export async function closePr(options, { env = process.env, ghCommand = "gh", run = runChild } = {}) {
  const ctx = { env, ghCommand, run };
  const slug = parseRepoSlug(options.repo);
  let commentText;
  if (options.commentFile !== undefined) {
    try {
      commentText = (await readFile(options.commentFile, "utf8")).trim();
    } catch (error) {
      throw refusal("comment_file_unreadable", `Cannot read --comment-file ${options.commentFile}: ${error instanceof Error ? error.message : String(error)}`, "Fix the path given to --comment-file, then rerun.");
    }
    if (commentText === "") {
      throw refusal("comment_file_empty", `--comment-file ${options.commentFile} is empty`, "Put the closing note in --comment-file or drop the flag, then rerun.");
    }
  }
  const data = await graphql(PR_QUERY, { owner: slug.owner, name: slug.name, number: options.pr }, ctx);
  const pr = data?.repository?.pullRequest;
  const base = { ok: true, repo: options.repo, pr: options.pr, reason: options.reason ?? null, commentUrl: null, branchDeleted: false, branchKeptReason: null };
  const ghArgs = (verb) => ["pr", verb, String(options.pr), "--repo", options.repo];
  if (!pr) {
    throw refusal("pr_not_found", `PR ${options.pr} was not found in ${options.repo}`, "Check the number with scripts/github/view-pr.mjs.");
  }
  if (options.reopen) {
    if (pr.state !== "CLOSED") {
      throw refusal("not_closed", `PR ${options.pr} is ${pr.state}, not a closed PR; only a closed unmerged PR reopens`, "Read the PR with scripts/github/view-pr.mjs.");
    }
    if (pr.timelineItems.nodes[0]?.actor?.login !== data.viewer.login) {
      throw refusal("closed_by_other", `PR ${options.pr} was not last closed by ${data.viewer.login}; reopen undoes only your own close`, "Ask the actor who closed it, or open a new PR.");
    }
    if (!pr.headRef) {
      throw refusal("head_branch_missing", `The head branch of PR ${options.pr} no longer exists`, "Restore the branch, or open a new PR.");
    }
    assertGithubWriteStubbedInTestMode(run, "pr reopen", { env });
    assertGhSuccess(await run(ghCommand, ghArgs("reopen"), env), "gh pr reopen");
    return { ...base, action: "reopened" };
  }
  if (pr.state !== "OPEN") {
    throw refusal(pr.state === "MERGED" ? "pr_merged" : "pr_already_closed", `PR ${options.pr} is ${pr.state}; only an open PR closes`, "Read the PR with scripts/github/view-pr.mjs.");
  }
  let body = `Closing as ${options.reason}.`;
  if (commentText !== undefined) body += `\n\n${commentText}`;
  // Only the guard throw is a comment_refused; a commentIssue failure reaches runCli with DEFAULT_RECOVERY.
  try {
    guardCommentBodyNoIssuePrIds(body, { ref: "issue comment body" });
  } catch (error) {
    throw refusal("comment_refused", error instanceof Error ? error.message : String(error), "Remove the operator-owned line or bare hash reference from --comment-file, then rerun; the PR is still open.");
  }
  const comment = await commentIssue({ repo: options.repo, issue: options.pr, body }, ctx);
  assertGhSuccess(await run(ghCommand, ghArgs("close"), env), "gh pr close");
  const result = { ...base, action: "closed", commentUrl: comment.commentUrl };
  if (options.deleteBranch && pr.headRef) {
    try {
      result.branchKeptReason = await branchKeepReason(pr, data.repository.defaultBranchRef?.name, slug, ctx);
      if (result.branchKeptReason === null) {
        const ref = pr.headRef.name.split("/").map(encodeURIComponent).join("/");
        assertGhSuccess(await run(ghCommand, ["api", "-X", "DELETE", `repos/${options.repo}/git/refs/heads/${ref}`], env), "gh api DELETE git ref");
        result.branchDeleted = true;
      }
    } catch (error) {
      throw refusal("branch_delete_failed", `PR ${options.pr} is closed (comment ${comment.commentUrl}) but the branch delete failed: ${error instanceof Error ? error.message : String(error)}`, "The PR is closed and the branch stays; leave it, or ask the operator to delete it after checking that no open PR uses it as head or base.");
    }
  }
  return result;
}

export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run = runChild } = {},
) {
  let options;
  try {
    options = parseClosePrCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Validate --jq before any write so a bad filter cannot fail after the PR closed.
  const jqSyntaxError = preflightJqFilter(options.jq, { stderr });
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const fieldsError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (fieldsError !== undefined) return fieldsError;
  let result;
  try {
    result = await closePr(options, { env, ghCommand, run });
  } catch (error) {
    stderr.write(`${JSON.stringify({ ok: false, reason: error?.reason, error: error instanceof Error ? error.message : String(error), recovery: error?.recovery ?? DEFAULT_RECOVERY })}\n`);
    return 1;
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
