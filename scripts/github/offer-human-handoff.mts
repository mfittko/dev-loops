#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { checkReviewers, editPullRequest, requestReviewers } from "@dev-loops/core/github/pr-writes";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { resolveHandoffCandidates, type HandoffDeps, type Run } from "./resolve-handoff-candidates.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage: offer-human-handoff.mjs --repo <owner/name> --pr <number> [--assign <login>...] [--request-review <login>...] [--changed-files <csv>] [--pr-author <login>]
Human-handoff offer at the pre-approval / merge-handoff boundary (#920, Request B
of #910). OFFER-only: without --assign/--request-review it resolves and prints
the candidate list (the "offer"); the operator confirms who takes it. With
--assign / --request-review it performs the confirmed action on the pull request,
the assignees first. A refused review request leaves the assignees in place.

This pairs with autonomy.humanMergeOnly: when human-merge is enforced, the offer
names who should take the merge. No-op when approval is disabled
(default) — prints an empty offer.

Required:
  --repo <owner/name>
  --pr <number>
Optional:
  --assign <login>          Add a confirmed assignee (repeatable).
  --request-review <login>  Request review from a confirmed reviewer (repeatable).
                            \`org/team\` requests a team of the repository owner.
  --changed-files <csv>     Forwarded to the candidate resolver.
  --pr-author <login>       Forwarded to the candidate resolver.
Output (stdout, JSON):
  Offer mode:  { "ok": true, "mode": "offer", "enabled", "candidates": [...], ... }
  Apply mode:  { "ok": true, "mode": "apply", "assigned": [...], "requestedReview": [...] }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (including disabled no-op offer)
  1  Argument error, config load failure or GitHub failure
  2  Wrong --jq or --fields selector`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

// A login flag value with the leading `@` stripped and trimmed. Reject an empty
// result (e.g. `--assign @`) so a blank login can never reach the write.
function loginValue(value: string, flag: string) {
  const login = value.trim().replace(/^@/, "").trim();
  if (login === "") throw parseError(`${flag} requires a non-empty login`);
  return login;
}

interface Handoff {
  repo: string;
  pr: number;
  assign: string[];
  requestReview: string[];
}

type OfferOptions = OutputOptions & Handoff & { changedFiles?: string[]; prAuthor?: string };

type OfferArgs = OutputOptions & { repo?: string; pr?: string; assign?: string[]; requestReview?: string[]; changedFiles?: string; prAuthor?: string };

export function parseOfferCliArgs(argv: string[]): OfferOptions {
  const args = parseCommandArgs<OfferArgs>(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    pr: { type: "string" },
    assign: { type: "string", multiple: true },
    "request-review": { type: "string", multiple: true },
    "changed-files": { type: "string" },
    "pr-author": { type: "string" },
  }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return { ...options, repo: "", pr: 0, assign: [], requestReview: [] };
  const { repo } = args;
  const pr = args.pr === undefined ? undefined : parsePrNumber(args.pr, parseError);
  const assign = (args.assign ?? []).map((value) => loginValue(value, "--assign"));
  const requestReview = (args.requestReview ?? []).map((value) => loginValue(value, "--request-review"));
  const changedFiles = args.changedFiles?.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const prAuthor = args.prAuthor?.trim().replace(/^@/, "");
  if (repo === undefined || pr === undefined) {
    throw parseError("Offering human handoff requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return { ...options, repo, pr, assign, requestReview, changedFiles, prAuthor };
}

/**
 * Perform the confirmed assign / request-review actions, in that order.
 * OFFER-only contract: this is reached only when the operator passed
 * --assign / --request-review (the confirmation). It never auto-assigns.
 * `run` only attests a stub to the test-mode write guard.
 */
export async function applyHandoff({ repo, pr, assign, requestReview }: Handoff, { env = process.env, run }: { env?: NodeJS.ProcessEnv; run?: Run } = {}) {
  const runtime = { env, ...(run && { runChild: run }) };
  // `checkReviewers` accepts Copilot for `pr create`, but this command cannot request it.
  const copilot = requestReview.find((name) => /^@?copilot$/iu.test(name));
  if (copilot) throw new Error(`reviewer '${copilot}' cannot be requested here; run request-copilot-review.mjs --repo ${repo} --pr ${pr}`);
  // A reviewer that cannot be requested is refused before the assignee write.
  if (requestReview.length > 0) await checkReviewers({ repo, reviewers: requestReview }, runtime);
  if (assign.length > 0) await editPullRequest({ repo, pr, addAssignees: assign }, runtime);
  if (requestReview.length > 0) {
    await requestReviewers({ repo, pr, reviewers: requestReview }, runtime).catch((error: Error) => {
      if (assign.length > 0) error.message = `${error.message} (already assigned: ${assign.join(", ")})`;
      throw error;
    });
  }
  return { ok: true, mode: "apply", assigned: assign, requestedReview: requestReview };
}

type Seams = Pick<HandoffDeps, "config" | "repoRoot" | "run" | "readFile">;

async function operate(options: OfferOptions, { env, cwd, repoRoot = cwd ?? process.cwd(), run, config, readFile }: CommandContext & Seams) {
  // Loaded before the apply branch, so a broken file refuses the write too.
  const settings = config !== undefined ? config : (await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) })).config;
  // Apply mode: operator confirmed an assignee/reviewer.
  if (options.assign.length > 0 || options.requestReview.length > 0) {
    return applyHandoff(
      { repo: options.repo, pr: options.pr, assign: options.assign, requestReview: options.requestReview },
      { env, run },
    );
  }

  // Offer mode: resolve + print candidates, assign nobody.
  const offer = await resolveHandoffCandidates(
    { repo: options.repo, pr: options.pr, changedFiles: options.changedFiles, prAuthor: options.prAuthor ?? null },
    { config: settings, repoRoot, env, run, readFile },
  );
  return { ...offer, mode: "offer" };
}

const SHELL: CommandShell<OfferOptions, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseOfferCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
