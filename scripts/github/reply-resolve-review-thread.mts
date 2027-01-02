#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import process from "node:process";
import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { parseCommandArgs, parsePositiveInteger, parseAllowedRefsCsv } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { NO_OVERRIDE_BODY_REMEDY, assertWritableBody } from "@dev-loops/core/github/issue-ops";
import {
  assertFixedReplyShas,
  markDeclinedReply,
  REPLY_DISPOSITIONS,
  replyAndMaybeResolve,
  validateResolutionMessage,
} from "./_review-thread-mutations.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL } from "./_comment-trust-config.mts";

export { hasCommitShaReference } from "./_review-thread-mutations.mts";

const USAGE = `Usage: dev-loops reply-resolve-review-thread --repo <owner/name> --pr <n> --comment-id <n> --thread-id <id> --body-file <path> --disposition <fixed|deferred|rejected>

Reply to a review thread comment and resolve the thread.

Required:
  --repo <owner/name>      GitHub repository slug
  --pr <n>                 Pull request number
  --comment-id <n>         GraphQL databaseId of the comment to reply to
  --thread-id <id>         GraphQL node ID of the review thread
  --body-file <path>       Path to file containing the reply body text
  --disposition <d>        fixed, deferred or rejected. A fixed reply must contain the full
                           40-character SHA of the fixing commit, contained in the PR head.
                           Only a rejected reply gets the hidden decline marker

Optional:
  --allowed-refs <csv>     Explicit allowlist of issue/PR ids a deliberate cross-ref
                           may cite in this reply body (no-ids rule opens this door
                           only for an explicit, deliberate reference)

${JQ_OUTPUT_USAGE}`;

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

interface ReplyOptions extends OutputOptions {
  repo: string;
  pr: number;
  commentId: number;
  threadId: string;
  bodyFile: string;
  disposition: string;
  allowedRefs: string[];
}

function parseCliArgs(argv: string[]): ReplyOptions {
  const args = parseCommandArgs<ReplyOptions>(argv, {
    ...COMMAND_OPTIONS,
    silent: { ...COMMAND_OPTIONS.silent, inline: "refuse" },
    repo: { type: "string" },
    pr: { type: "string" },
    "comment-id": { type: "string" },
    "thread-id": { type: "string" },
    "body-file": { type: "string" },
    disposition: { type: "string" },
    "allowed-refs": { type: "string" },
  }, parseError, { positionalLabel: null });

  if (args.help) return args;

  if (!args.repo) throw parseError("Missing required option: --repo");
  if (!args.pr) throw parseError("Missing required option: --pr");
  if (!args.commentId) throw parseError("Missing required option: --comment-id");
  if (!args.threadId) throw parseError("Missing required option: --thread-id");
  if (!args.bodyFile) throw parseError("Missing required option: --body-file");
  if (!args.disposition || !REPLY_DISPOSITIONS.includes(args.disposition)) {
    throw parseError(`Missing or invalid required option: --disposition must be one of ${REPLY_DISPOSITIONS.join("|")}`);
  }

  parseRepoSlug(args.repo);
  return {
    ...args,
    pr: parsePositiveInteger(String(args.pr), "--pr", parseError),
    commentId: parsePositiveInteger(String(args.commentId), "--comment-id", parseError),
    allowedRefs: args.allowedRefs ? parseAllowedRefsCsv(args.allowedRefs, "--allowed-refs", parseError) : [],
  };
}

async function operate(parsed: ReplyOptions, { env, ghCommand }: CommandContext) {
  const { repo: repoSlug, pr, commentId, threadId, bodyFile, allowedRefs, disposition } = parsed;
  const rawBody = await readFile(bodyFile, "utf8");
  if (rawBody.trim().length === 0) throw new Error("--body-file must contain non-empty text");
  assertWritableBody(rawBody, `--body-file ${bodyFile}`, false, NO_OVERRIDE_BODY_REMEDY);
  validateResolutionMessage(rawBody);
  if (disposition === "fixed") {
    await assertFixedReplyShas([rawBody], { repo: repoSlug, pr }, { env });
  }

  const result = await replyAndMaybeResolve(
    { repo: repoSlug, pr, commentId, threadId, body: markDeclinedReply(rawBody, disposition), resolve: true, allowedRefs },
    { env, ghCommand },
  );

  return {
    ok: true, repo: repoSlug, pr, commentId, threadId,
    replyId: result.replyId, replyUrl: result.replyUrl, resolved: true,
  };
}

const SHELL: CommandShell<ReplyOptions, Awaited<ReturnType<typeof operate>>> = {
  ...TRUST_REFUSAL,
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate,
  loadTrust: (_options, { cwd }) => loadCommentTrustConfig({ repoRoot: cwd }),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
