#!/usr/bin/env node
import { parseArgs } from "node:util";
import { HookCommitRefusal, SCRIPT_ROUTE, computeProposal, resolveMainCheckout } from "@dev-loops/core/github/ask-hook-commit";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage: hook-commit-proposal.mjs --lane <kind>-<n> [--jq <filter>] [--silent]

Read-only (HOOK-COMMIT-ASK-APPROVAL, ADR 4002). Resolves the lane worktree from the main checkout and prints
{ ok: true, repo, lane, branch, parentSha, paths, digest, diff, ask } for every change under .claude/hooks/.
Pass \`ask\` to AskUserQuestion unchanged. The PostToolUse hook commits the approved diff on a Yes.
Exit 1 and { ok: false, code, message, recovery } for invalid_arguments, not_a_repository, lane_not_found, no_hook_changes (resume the lane),
branch_refused, branch_unreadable, index_revert_staged or proposal_failed (any other failure).
Without the Claude Code ask dialog (Pi, Codex) the operator commits the hook files through the scoped script.

${JQ_OUTPUT_USAGE}`;

// no_hook_changes means resume the lane; every other refusal also names the no-dialog route (R12).
const withRoute = (code, recovery) => (code === "no_hook_changes" ? recovery : `${recovery} ${SCRIPT_ROUTE}`);

const refuse = (stdout, code, message, recovery) => {
  stdout.write(`${JSON.stringify({ ok: false, code, message, recovery: withRoute(code, recovery) })}\n`);
  process.exitCode = 1;
};

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd() } = {}) {
  const args = {};
  try {
    const { tokens } = parseArgs({ args: argv, options: { lane: { type: "string" }, help: { type: "boolean" }, ...JQ_OUTPUT_PARSE_OPTIONS }, strict: true, tokens: true });
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (token.name === "lane") args.lane = token.value;
      else if (token.name === "help") args.help = true;
      else matchJqOutputToken(token, args);
    }
    if (!args.help && !args.lane) throw new Error("--lane is required");
  } catch (error) {
    return refuse(stdout, "invalid_arguments", error.message, "run with --help for the usage");
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  let mainCheckout;
  try {
    mainCheckout = resolveMainCheckout(cwd);
  } catch (error) {
    return refuse(stdout, "not_a_repository", error.message, "run from inside the dev-loops checkout or one of its lane worktrees");
  }
  let result;
  try {
    const { ok, repo, lane, branch, parentSha, paths, digest, diff, ask } = computeProposal(mainCheckout, args.lane);
    result = { ok, repo, lane, branch, parentSha, paths, digest, diff, ask };
  } catch (error) {
    result = error instanceof HookCommitRefusal
      ? { ok: false, code: error.code, message: error.message, recovery: withRoute(error.code, error.recovery) }
      : { ok: false, code: "proposal_failed", message: String(error?.stderr?.toString?.().trim() || error?.message || error).split("\n")[0], recovery: withRoute("proposal_failed", "Check the lane worktree with `git status` (an unborn HEAD or a locked repository stops the proposal), then run the proposal again.") };
  }
  process.exitCode = emitResult(result, { jq: args.jq, fields: args.fields, silent: args.silent, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) await main();
