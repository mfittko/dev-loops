#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { assertGhSuccess, booleanFlagValue, parseCommandArgs, parsePrNumber, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { commentIssue } from "@dev-loops/core/github/issue-ops";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { closePullRequest, reopenPullRequest } from "@dev-loops/core/github/pr-writes";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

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
  2  Wrong --jq or --fields selector`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface CloseOptions extends OutputOptions {
  repo?: string;
  pr?: number;
  reason?: string;
  commentFile?: string;
  deleteBranch: boolean;
  reopen: boolean;
}
/** A parsed call: the parser refused a missing repo or number. */
type CloseRequest = CloseOptions & Required<Pick<CloseOptions, "repo" | "pr">>;
interface Seams {
  run?: typeof runChild;
}
interface GhContext {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  run: typeof runChild;
}
/** The fields that PR_QUERY selects. */
interface LivePr {
  state: string;
  isCrossRepository: boolean;
  headRef: { name: string } | null;
  timelineItems: { nodes: Array<{ actor?: { login?: string } | null }> };
}
interface Closed {
  ok: true;
  repo: string;
  pr: number;
  action?: "closed" | "reopened";
  reason: string | null;
  commentUrl: string | null;
  branchDeleted: boolean;
  branchKeptReason: string | null;
}
interface Refused {
  reason?: string;
  recovery?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  reason: { type: "string" },
  "comment-file": { type: "string" },
  "delete-branch": { type: "boolean", read: booleanFlagValue },
  reopen: { type: "boolean", read: booleanFlagValue },
};

const PR_QUERY = "query($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequest(number:$number){state isCrossRepository headRef{name} timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{actor{login}}}}}}}";
const OTHER_PRS_QUERY = "query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){asHead:pullRequests(states:OPEN,headRefName:$branch,first:1){totalCount} asBase:pullRequests(states:OPEN,baseRefName:$branch,first:1){totalCount} parent{upstream:pullRequests(states:OPEN,headRefName:$branch,first:1){totalCount}}}}";
const DEFAULT_RECOVERY = "Read the PR with scripts/github/view-pr.mjs before retrying; an earlier write step may already have landed.";

const refusal = (reason: string, message: string, recovery: string) => Object.assign(new Error(message), { reason, recovery });

export function parseClosePrCliArgs(argv: readonly string[]): CloseRequest {
  const { repo, pr, help, jq, silent = false, ...rest } =
    parseCommandArgs<Omit<Partial<CloseOptions>, "pr"> & { pr?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  // `as`: a help run has no required value, and the runner reads only `help` from it.
  const options = { repo: undefined, pr: undefined, reason: undefined, commentFile: undefined, deleteBranch: false, reopen: false, jq, silent, ...rest, help: false } as CloseRequest & { pr?: number };
  if (help) return { ...options, help };
  options.repo = repo?.trim() as string;
  if (pr !== undefined) options.pr = parsePrNumber(pr, parseError);
  const fail = (message: string, recovery: string) => Object.assign(parseError(message), { recovery });
  if (options.repo === undefined || options.pr === undefined) {
    throw fail("Closing a PR requires both --repo <owner/name> and --pr <number>", "Rerun with --repo <owner/name> --pr <number>.");
  }
  if (options.reopen) {
    if (options.reason !== undefined || options.commentFile !== undefined || options.deleteBranch) {
      throw fail("--reopen cannot combine with --reason, --comment-file or --delete-branch", "Rerun with only --repo, --pr and --reopen.");
    }
  } else if (!REASONS.includes(options.reason ?? "")) {
    throw fail(`--reason must be one of ${REASONS.join(", ")}`, `Rerun with --reason ${REASONS.join("|")}.`);
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw fail(error instanceof Error ? error.message : String(error), "Rerun with --repo <owner/name>.");
  }
  return options;
}

async function graphql(query: string, vars: Record<string, string | number>, { env, ghCommand, run }: GhContext) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(vars)) args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
  const result = await run(ghCommand, args, env);
  assertGhSuccess(result, "gh api graphql");
  return JSON.parse(result.stdout).data;
}

// Why the head branch must stay, or null when it is safe to delete.
async function branchKeepReason(pr: LivePr & { headRef: { name: string } }, defaultBranch: string | undefined, { owner, name }: { owner: string; name: string }, ctx: GhContext) {
  if (pr.isCrossRepository) return "fork_head";
  if (pr.headRef.name === defaultBranch) return "default_branch";
  const data = await graphql(OTHER_PRS_QUERY, { owner, name, branch: pr.headRef.name }, ctx);
  const { asHead, asBase, parent } = data.repository;
  // A fork's parent can hold an open PR from this head ref; the name match is conservative (keeps on any same-named head).
  return asHead.totalCount + asBase.totalCount + (parent?.upstream?.totalCount ?? 0) > 0 ? "other_open_pr" : null;
}

export async function closePr(options: CloseRequest, { env = process.env, ghCommand = "gh", run = runChild }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string } = {}): Promise<Closed> {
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
  const pr: LivePr | null | undefined = data?.repository?.pullRequest;
  const base: Closed = { ok: true, repo: options.repo, pr: options.pr, reason: options.reason ?? null, commentUrl: null, branchDeleted: false, branchKeptReason: null };
  const target = { repo: options.repo, pr: options.pr };
  const writeCtx = { env, ghCommand, runChild: run };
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
    await reopenPullRequest(target, writeCtx);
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
  await closePullRequest(target, writeCtx);
  const result: Closed = { ...base, action: "closed", commentUrl: comment.commentUrl };
  if (options.deleteBranch && pr.headRef) {
    try {
      result.branchKeptReason = await branchKeepReason({ ...pr, headRef: pr.headRef }, data.repository.defaultBranchRef?.name, slug, ctx);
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

const SHELL: CommandShell<CloseRequest, Closed, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseClosePrCliArgs,
  operate: (options, { env, ghCommand, run }) => closePr(options, { env, ghCommand, run }),
  formatError: (error) => {
    const { reason, recovery } = (error ?? {}) as Refused;
    return JSON.stringify({ ok: false, reason, error: error instanceof Error ? error.message : String(error), recovery: recovery ?? DEFAULT_RECOVERY });
  },
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
