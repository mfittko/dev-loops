#!/usr/bin/env node
import process from "node:process";
import { ghAsync } from "@dev-loops/core/github/gh-call-log";
import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { parseCliTokens, parsePositiveInteger } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { isCopilotLogin, isGateMachineArtifactBody, matchGateReviewCommentHeader } from "@dev-loops/core/github/copilot-helpers";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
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
const UNRESOLVE_MUTATION = `mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id isResolved } } }`;

const unresolveRefusal = (reason, remedy) => Object.assign(new Error(`${reason}: ${remedy}`), { reason });

async function ghRun(args) {
  return (await ghAsync(args, { env: process.env })).stdout;
}

async function gql(run, query, id) {
  let out;
  try {
    out = await run(["api", "graphql", "--raw-field", `id=${id}`, "--raw-field", `query=${query}`]);
  } catch (err) {
    if (/Could not resolve to a node/.test(`${err?.stderr ?? ""}${err?.message ?? ""}`)) return { data: { node: null } };
    throw err;
  }
  try {
    return JSON.parse(out);
  } catch (err) {
    throw new Error(`Malformed gh JSON for thread ${id} (${query.trim().split("(")[0]}): ${err.message}`);
  }
}

export async function unresolveReviewThread({ repo, pr, threadId }, { run = ghRun } = {}) {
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
  const result = (await gql(run, UNRESOLVE_MUTATION, threadId))?.data?.unresolveReviewThread?.thread;
  if (result?.isResolved !== false) throw new Error(`Review thread did not unresolve successfully: ${threadId}`);
  return { ok: true, threadId, isResolved: false };
}

function parseError(message) {
  return Object.assign(new Error(message), { usage: USAGE });
}

export function parseCliArgs(argv) {
  const values = Object.fromEntries(parseCliTokens(argv, {
    ...COMMAND_OPTIONS,
    silent: { ...COMMAND_OPTIONS.silent, inline: "refuse" },
    repo: { type: "string" },
    pr: { type: "string" },
    "thread-id": { type: "string" },
  }, parseError, { help: true }).values);
  if (values.help) return { help: true };
  for (const name of ["repo", "pr", "thread-id"]) {
    if (!values[name]) throw parseError(`Missing required option: --${name}`);
  }
  const { owner, name } = parseRepoSlug(values.repo);
  const threadId = values["thread-id"].trim();
  if (!threadId) throw parseError("Missing required option: --thread-id");
  return {
    repo: `${owner}/${name}`,
    pr: parsePositiveInteger(values.pr, "--pr", parseError),
    threadId,
    jq: values.jq,
    silent: values.silent === true,
    fields: values.fields,
  };
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (parsed) => unresolveReviewThread(parsed),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
