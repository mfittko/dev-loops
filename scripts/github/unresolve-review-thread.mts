#!/usr/bin/env node
import process from "node:process";
import { ghAsync } from "@dev-loops/core/github/gh-call-log";
import { unresolveThread } from "@dev-loops/core/github/pr-writes";
import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { parseCommandArgs, parsePositiveInteger } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { isCopilotLogin } from "@dev-loops/core/github/copilot-helpers";
import { isGateMachineArtifactBody, matchGateReviewCommentHeader } from "@dev-loops/core/github/gate-verdict-comment";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { formatCliError } from "../_core-helpers.mts";

const USAGE = `Usage: dev-loops-run scripts/github/unresolve-review-thread.mjs --repo <owner/name> --pr <n> --thread-id <id>

Reopen a resolved review thread (undo of a wrong or premature resolve). Any actor except a read-only
role may run it. The read-only roles are the judge on Claude Code (denied through the read-only judge boundary of the
Bash hook), and the judge, the review role and an unresolved role on Pi.

Refuses with a named reason: thread_not_resolved, thread_not_on_pr, pr_closed_or_merged,
thread_author_not_reviewer (the thread's first comment is neither Copilot nor a gate review).

${JQ_OUTPUT_USAGE}`;

const THREAD_QUERY = `query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread {
  id isResolved
  pullRequest { number state repository { nameWithOwner } }
  comments(first: 1) { nodes { author { login } pullRequestReview { body } } }
} } }`;

const unresolveRefusal = (reason: string, remedy: string) => Object.assign(new Error(`${reason}: ${remedy}`), { reason });

type Run = (args: string[]) => Promise<string>;
type WriteRuntime = Parameters<typeof unresolveThread>[1];

async function ghRun(args: string[], env = process.env) {
  return String((await ghAsync(args, { env })).stdout);
}

async function gql(run: Run, query: string, id: string) {
  let out;
  try {
    out = await run(["api", "graphql", "--raw-field", `id=${id}`, "--raw-field", `query=${query}`]);
  } catch (err) {
    if (err instanceof Error && /Could not resolve to a node/.test(`${"stderr" in err ? err.stderr : ""}${err.message}`)) return { data: { node: null } };
    throw err;
  }
  try {
    return JSON.parse(out);
  } catch (err) {
    throw new Error(`Malformed gh JSON for thread ${id} (${query.trim().split("(")[0]}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function unresolveReviewThread({ repo, pr, threadId }: { repo: string; pr: number; threadId: string }, { runtime, run = (args) => ghRun(args, runtime?.env) }: { run?: Run; runtime?: WriteRuntime } = {}) {
  const thread = (await gql(run, THREAD_QUERY, threadId))?.data?.node;
  const onPr = thread?.pullRequest;
  if (!thread?.id || onPr?.number !== pr || onPr?.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) {
    throw unresolveRefusal("thread_not_on_pr",
      `thread ${threadId} is not on ${repo}#${pr}. Re-list threads with \`dev-loops gate capture-threads --repo ${repo} --pr ${pr}\` and pass an id from that snapshot.`);
  }
  if (onPr.state !== "OPEN") {
    throw unresolveRefusal("pr_closed_or_merged",
      `${repo}#${pr} is ${onPr.state}. Open a follow-up issue for the finding instead of reopening a thread on a closed PR.`);
  }
  if (!thread.isResolved) {
    throw unresolveRefusal("thread_not_resolved",
      `thread ${threadId} is already unresolved. Dispatch the fixer on it; no unresolve is needed.`);
  }
  // ponytail: a human review pasting a gate marker passes this author check; acceptable for a coordinator-only undo.
  const first = thread.comments?.nodes?.[0];
  const reviewBody = first?.pullRequestReview?.body ?? "";
  if (!isCopilotLogin(first?.author?.login) && !isGateMachineArtifactBody(reviewBody) && matchGateReviewCommentHeader(reviewBody) === null) {
    throw unresolveRefusal("thread_author_not_reviewer",
      `thread ${threadId} was not opened by Copilot or a gate review. Ask the operator to reopen a human thread in the GitHub UI, or post a new gate finding.`);
  }
  // gh-wire refuses an answer that does not show the thread as unresolved.
  await unresolveThread(threadId, runtime);
  return { ok: true, threadId, isResolved: false };
}

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

interface UnresolveOptions extends OutputOptions {
  repo: string;
  pr: number;
  threadId: string;
}

export function parseCliArgs(argv: string[]): UnresolveOptions {
  const args = parseCommandArgs<UnresolveOptions>(argv, {
    ...COMMAND_OPTIONS,
    silent: { ...COMMAND_OPTIONS.silent, inline: "refuse" },
    repo: { type: "string" },
    pr: { type: "string" },
    "thread-id": { type: "string" },
  }, parseError, { positionalLabel: null });
  if (args.help) return args;
  if (!args.repo) throw parseError("Missing required option: --repo");
  if (!args.pr) throw parseError("Missing required option: --pr");
  const threadId = args.threadId?.trim();
  if (!threadId) throw parseError("Missing required option: --thread-id");
  const { owner, name } = parseRepoSlug(args.repo);
  return { ...args, repo: `${owner}/${name}`, pr: parsePositiveInteger(String(args.pr), "--pr", parseError), threadId };
}

const SHELL: CommandShell<UnresolveOptions, Awaited<ReturnType<typeof unresolveReviewThread>>> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (parsed, { env }) => unresolveReviewThread(parsed, { runtime: { env } }),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
