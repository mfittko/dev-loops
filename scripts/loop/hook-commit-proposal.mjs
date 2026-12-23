#!/usr/bin/env node
import { parseArgs } from "node:util";
import { HOOK_COMMIT_STALE_RECOVERY, HookCommitRefusal, SCRIPT_ROUTE, commitApprovedHookDiff, computeProposal, resolveMainCheckout, writeProposalDiffFile } from "@dev-loops/core/github/ask-hook-commit";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;
const USAGE = `Usage: hook-commit-proposal.mjs --lane <kind>-<n> [--commit <digest>] [--jq <filter>] [--silent]

Without --commit it changes no repository state (HOOK-COMMIT-ASK-APPROVAL, ADR 4002) and writes the diff file
<main checkout>/tmp/hook-commit-proposals/<lane>-<64-hex>.diff. It resolves the lane worktree from the main checkout and prints
{ ok: true, repo, lane, branch, parentSha, paths, digest, diff, diffFile, ask } for every change under .claude/hooks/
and in scripts/github/merge-pr.mjs.
Tell the operator to open diffFile before answering. Pass \`ask\` to AskUserQuestion unchanged. The PostToolUse hook commits the approved diff on a Yes
when the diff file still hashes to the digest.
--commit <digest> is the operator route without the ask dialog: it recomputes the proposal and commits it (secret scan, parent-pinned
ref update, index sync) only when its digest equals <digest>, then prints { ok: true, sha, branch, paths }. Run it in a terminal after
you review the --lane output. A digest mismatch commits nothing (stale_proposal).
Exit 1 and { ok: false, code, message, recovery } for invalid_arguments, not_a_repository, lane_not_found, no_hook_changes (resume the lane),
control_characters, branch_refused, branch_unreadable, index_revert_staged, stale_proposal, scanner_missing, secret_scan_hit,
secret_scan_error, invalid_branch, index_sync_failed or proposal_failed (an error that is not one of these refusals).
${SCRIPT_ROUTE}

${JQ_OUTPUT_USAGE}`;

// no_hook_changes means resume the lane, scanner_missing has its own operator recovery (the --commit route runs the same scan) and index_sync_failed follows a commit that already exists (only the git reset remains); every other refusal also names the no-dialog route (R12).
const ROUTELESS_CODES = new Set(["no_hook_changes", "scanner_missing", "index_sync_failed"]);
const withRoute = (code, recovery) => (ROUTELESS_CODES.has(code) ? recovery : `${recovery} ${SCRIPT_ROUTE}`);

const refuse = (stdout, code, message, recovery) => {
  stdout.write(`${JSON.stringify({ ok: false, code, message, recovery: withRoute(code, recovery) })}\n`);
  process.exitCode = 1;
};

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd() } = {}) {
  const args = {};
  try {
    const { tokens } = parseArgs({ args: argv, options: { lane: { type: "string" }, commit: { type: "string" }, help: { type: "boolean" }, ...JQ_OUTPUT_PARSE_OPTIONS }, strict: true, tokens: true });
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (token.name === "lane") args.lane = token.value;
      else if (token.name === "commit") args.commit = token.value;
      else if (token.name === "help") args.help = true;
      else matchJqOutputToken(token, args);
    }
    if (!args.help && !args.lane) throw new Error("--lane is required");
    if (args.commit !== undefined && !DIGEST_RE.test(args.commit)) throw new Error("--commit takes the sha256:<64-hex> digest printed by the --lane output");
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
    const proposal = computeProposal(mainCheckout, args.lane);
    if (args.commit === undefined) {
      writeProposalDiffFile(proposal);
      const { ok, repo, lane, branch, parentSha, paths, digest, diff, diffFile, ask } = proposal;
      result = { ok, repo, lane, branch, parentSha, paths, digest, diff, diffFile, ask };
    } else {
      // Typing the digest of the reviewed proposal is the consent: a different recomputed digest commits nothing.
      if (proposal.digest !== args.commit) throw new HookCommitRefusal("stale_proposal", `stale proposal: the recomputed digest ${proposal.digest} differs from ${args.commit}`, HOOK_COMMIT_STALE_RECOVERY);
      const { sha, branch, paths } = commitApprovedHookDiff({ facts: proposal, yesDescription: proposal.yesDescription, mainCheckout });
      result = { ok: true, sha, branch, paths };
    }
  } catch (error) {
    result = error instanceof HookCommitRefusal
      ? { ok: false, code: error.code, message: error.message, recovery: withRoute(error.code, error.recovery) }
      : { ok: false, code: "proposal_failed", message: String(error?.stderr?.toString?.().trim() || error?.message || error).split("\n")[0], recovery: withRoute("proposal_failed", "Check the lane worktree with `git status` (an unborn HEAD or a locked repository stops the proposal), then run the proposal again.") };
  }
  process.exitCode = emitResult(result, { jq: args.jq, fields: args.fields, silent: args.silent, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) await main();
