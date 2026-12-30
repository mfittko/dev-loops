#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, runChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveHandoffCandidates } from "./resolve-handoff-candidates.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const USAGE = `Usage: offer-human-handoff.mjs --repo <owner/name> --pr <number> [--assign <login>...] [--request-review <login>...] [--changed-files <csv>] [--pr-author <login>]
Human-handoff offer at the pre-approval / merge-handoff boundary (#920, Request B
of #910). OFFER-only: without --assign/--request-review it resolves and prints
the candidate list (the "offer"); the operator confirms who takes it. With
--assign / --request-review it performs the confirmed action via \`gh pr edit\`.

This pairs with autonomy.humanMergeOnly: when human-merge is enforced, the offer
names who should take the merge. No-op when approval is disabled
(default) — prints an empty offer.

Required:
  --repo <owner/name>
  --pr <number>
Optional:
  --assign <login>          Add a confirmed assignee (repeatable). Performs
                            \`gh pr edit --add-assignee\`.
  --request-review <login>  Request review from a confirmed reviewer (repeatable).
                            Performs \`gh pr edit --add-reviewer\`.
  --changed-files <csv>     Forwarded to the candidate resolver.
  --pr-author <login>       Forwarded to the candidate resolver.
Output (stdout, JSON):
  Offer mode:  { "ok": true, "mode": "offer", "enabled", "candidates": [...], ... }
  Apply mode:  { "ok": true, "mode": "apply", "assigned": [...], "requestedReview": [...] }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (including disabled no-op offer)
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();

const parseError = (message) => buildParseError(USAGE)(message);

// A login flag value with the leading `@` stripped and trimmed. Reject an empty
// result (e.g. `--assign @`) so a blank login can never reach `gh pr edit
// --add-assignee ""`.
function loginValue(value, flag) {
  const login = value.trim().replace(/^@/, "").trim();
  if (login === "") throw parseError(`${flag} requires a non-empty login`);
  return login;
}

export function parseOfferCliArgs(argv) {
  const args = parseCommandArgs(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    pr: { type: "string" },
    assign: { type: "string", multiple: true },
    "request-review": { type: "string", multiple: true },
    "changed-files": { type: "string" },
    "pr-author": { type: "string" },
  }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = {
    help: args.help === true, repo: args.repo, pr: undefined,
    assign: [], requestReview: [], changedFiles: undefined, prAuthor: undefined,
    jq: args.jq, silent: args.silent === true, fields: args.fields,
  };
  if (options.help) return options;
  if (args.pr !== undefined) options.pr = parsePrNumber(args.pr, parseError);
  options.assign = (args.assign ?? []).map((value) => loginValue(value, "--assign"));
  options.requestReview = (args.requestReview ?? []).map((value) => loginValue(value, "--request-review"));
  options.changedFiles = args.changedFiles?.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  options.prAuthor = args.prAuthor?.trim().replace(/^@/, "");
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("Offering human handoff requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

/**
 * Perform the confirmed assign / request-review actions via `gh pr edit`.
 * OFFER-only contract: this is reached only when the operator passed
 * --assign / --request-review (the confirmation). It never auto-assigns.
 * @returns {Promise<{ ok: boolean, mode: "apply", assigned: string[], requestedReview: string[] }>}
 */
export async function applyHandoff({ repo, pr, assign, requestReview }, { run = (cmd, args) => runChild(cmd, args), ghCommand = "gh" } = {}) {
  const ghArgs = ["pr", "edit", String(pr), "--repo", repo];
  for (const login of assign) ghArgs.push("--add-assignee", login);
  for (const login of requestReview) ghArgs.push("--add-reviewer", login);
  const result = await run(ghCommand, ghArgs);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `gh pr edit exited ${result.code}`);
  }
  return { ok: true, mode: "apply", assigned: assign, requestedReview: requestReview };
}

async function operate(options, { env, ghCommand, cwd, repoRoot = cwd ?? process.cwd(), run = (cmd, args, childEnv = env) => runChild(cmd, args, childEnv), config, readFile }) {
  // Apply mode: operator confirmed an assignee/reviewer.
  if (options.assign.length > 0 || options.requestReview.length > 0) {
    return applyHandoff(
      { repo: options.repo, pr: options.pr, assign: options.assign, requestReview: options.requestReview },
      { run, ghCommand },
    );
  }

  // Offer mode: resolve + print candidates, assign nobody.
  const offer = await resolveHandoffCandidates(
    { repo: options.repo, pr: options.pr, changedFiles: options.changedFiles, prAuthor: options.prAuthor ?? null },
    { config: config !== undefined ? config : (await loadDevLoopConfig({ repoRoot })).config, repoRoot, run, ghCommand, readFile },
  );
  return { ...offer, mode: "offer" };
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseOfferCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
