#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";

import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { reconcileGateEvidenceStatus } from "../github/reconcile-gate-evidence-status.mts";
import { viewPr } from "../github/view-pr.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { resolvePrConflicts } from "./resolve-pr-conflicts.mts";

const USAGE = `Usage: refresh-pr-base.mjs --repo <owner/name> --pr <number>

Clean base refresh of the PR branch checked out in the cwd (the lane worktree):
merge origin/<base>, push, let gate coordination record a carried verdict, and
re-fire a stale gate-evidence status. A resolved or failed merge is not pushed.

Output (stdout, JSON), exit 0:
  { "ok": true, "action": "verdict_current"|"coordinator_required",
    "reason"?: "resolver_error"|"conflicts_resolved"|"verdict_not_current",
    "headSha", "preMergeHead", "pushed", "preApprovalGate"?,
    "error"?, "conflictFiles"?, "gateEvidence"? }
Refusal (stdout, JSON), exit 1:
  { "ok": false, "error", "recovery" }

${JQ_OUTPUT_USAGE}`;

const gateCoordinationScript = () => fileURLToPath(new URL("./detect-pr-gate-coordination-state.mts", import.meta.url));
const CHILD_TIMEOUT_MS = 120_000;
const GATE_COORDINATION_TIMEOUT_MS = 300_000;

const RERUN = "run the script again";
const FIX_ARGS = "fix the arguments and run the script again";
const REPEAT = `${RERUN}; when the same refusal repeats, dispatch a coordinator`;
const LOCAL_STATE = "dispatch a coordinator for the lane; its base refresh handles the local state";

const refusal = (error: string, recovery: string) => Object.assign(new Error(error), { recovery });

interface Seams {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runChild?: typeof defaultRunChild;
  resolve?: typeof resolvePrConflicts;
  reconcile?: typeof reconcileGateEvidenceStatus;
}

/** The command cannot pass `readState`, so only `refreshPrBase` takes it. */
type RefreshOptions = Seams & {
  /** Reads the gate state in this process. Absent: a child runs the gate command, which releases the claim at a terminal action. The caller sets the time limit of this read. */
  readState?: (target: { repo: string; pr: number }) => Promise<any>;
};

/** The command's operation: resolves with the payload the command prints, refusals included. */
export async function refreshPrBase({ repo, pr }: { repo?: string; pr?: string | number } = {}, {
  cwd = process.cwd(),
  env = gitEnvNoDirOverrides(),
  runChild = defaultRunChild,
  resolve = resolvePrConflicts,
  reconcile = reconcileGateEvidenceStatus,
  readState,
}: RefreshOptions = {}) {
  let target;
  try {
    const { owner, name } = parseRepoSlug(repo!);
    target = { repo: `${owner}/${name}`, pr: parsePrNumber(String(pr)) };
  } catch (error) {
    return { ok: false, error: (error as Error).message, recovery: FIX_ARGS };
  }
  try {
    return await runBaseRefresh(target, { cwd, env, runChild, resolve, reconcile, readState });
  } catch (error) {
    const failure = error as Error & { recovery?: string };
    return { ok: false, error: failure.message, recovery: failure.recovery ?? REPEAT };
  }
}

async function runBaseRefresh({ repo, pr }: { repo: string; pr: number }, { cwd, env, runChild, resolve, reconcile, readState }: Required<Seams> & Pick<RefreshOptions, "readState">) {
  // A broken settings file refuses before the merge and the push.
  await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(cwd) });
  // The children of this script and of reconcile get the lane cwd and a timeout.
  // The children of resolvePrConflicts keep the bounds of resolve-pr-conflicts.mjs.
  const child: typeof defaultRunChild = (command, args, childEnv = env, stdinText, options) =>
    runChild(command, args, command === "git" ? gitEnvNoDirOverrides(childEnv) : childEnv, stdinText, { cwd, timeoutMs: CHILD_TIMEOUT_MS, ...options })
      .catch((error: Error) => ({ code: null as unknown as number, stdout: "", stderr: error.message }));
  const read = async (command: string, args: string[]) => {
    const result = await child(command, args);
    if (result.code !== 0) throw refusal(`${command} ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`, REPEAT);
    return result.stdout.trim();
  };

  const { pr: view } = await viewPr({ repo, pr, fields: "headRefOid,headRefName,baseRefName,isCrossRepository,state" }, { env, signal: AbortSignal.timeout(CHILD_TIMEOUT_MS) });
  if (view.state !== "OPEN") {
    const recoveries: Record<string, string> = {
      CLOSED: `operator: reopen the PR and ${RERUN}, or stop`,
      MERGED: "stop: a merged PR needs no base refresh",
    };
    const recovery = recoveries[view.state] ?? REPEAT;
    throw refusal(`the PR state is ${view.state || "missing"}, not OPEN`, recovery);
  }
  // A fork head lives on another remote, so `git push origin` would not update the PR.
  if (view.isCrossRepository !== false) {
    throw refusal("the PR is cross-repository, or gh did not say that it is not", LOCAL_STATE);
  }
  if (![view.headRefOid, view.headRefName, view.baseRefName].every((value) => typeof value === "string" && value !== "")) {
    throw refusal("gh pr view returned no headRefOid, headRefName or baseRefName", REPEAT);
  }
  if (await read("git", ["status", "--porcelain", "--untracked-files=no"])) {
    throw refusal("the worktree has tracked changes", LOCAL_STATE);
  }
  const branch = await read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  // A leading "+" would turn the push argument into a force refspec, a leading "-" into a flag.
  if (branch !== view.headRefName || /^[+-]/.test(branch)) {
    throw refusal(`checked-out branch ${branch} is not a pushable PR head branch ${view.headRefName}`, LOCAL_STATE);
  }
  const preMergeHead = await read("git", ["rev-parse", "HEAD"]);
  if (preMergeHead !== view.headRefOid) {
    throw refusal(`HEAD ${preMergeHead} is not the PR head ${view.headRefOid}`, LOCAL_STATE);
  }

  const reset = () => child("git", ["reset", "--keep", preMergeHead]);
  const notPushed = { ok: true, action: "coordinator_required", headSha: preMergeHead, preMergeHead, pushed: false };

  let merge;
  try {
    merge = await resolve({ base: view.baseRefName, repoRoot: cwd, verify: true, push: false }, { env });
  } catch (error) {
    const { message, conflictFiles } = error as Error & { conflictFiles?: string[] };
    const head = await read("git", ["rev-parse", "HEAD"]);
    if (head !== preMergeHead) throw refusal(`the resolver failed and left HEAD at ${head}: ${message}`, LOCAL_STATE);
    return { ...notPushed, reason: "resolver_error", error: message, conflictFiles };
  }
  // A resolved conflict records resolution_delta, so a gate must rerun.
  if (merge.action !== "clean_merge") {
    const undone = await reset();
    if (undone.code !== 0) throw refusal(`git reset --keep ${preMergeHead} failed: ${undone.stderr.trim()}`, LOCAL_STATE);
    return { ...notPushed, reason: "conflicts_resolved" };
  }

  const push = await child("git", ["push", "origin", view.headRefName]);
  if (push.code !== 0) {
    const undone = await reset();
    const note = undone.code === 0 ? "" : `; git reset --keep ${preMergeHead} failed: ${undone.stderr.trim()}`;
    throw refusal(`git push failed: ${push.stderr.trim() || `exit ${push.code}`}${note}`, undone.code === 0 ? REPEAT : LOCAL_STATE);
  }

  const headSha = await read("git", ["rev-parse", "HEAD"]);
  // Gate coordination stays the one writer of the carried-heads entry.
  const stateFromChild = async () => {
    const coordination = await child(
      process.execPath,
      [gateCoordinationScript(), "--repo", repo, "--pr", String(pr)],
      env,
      undefined,
      { timeoutMs: GATE_COORDINATION_TIMEOUT_MS },
    );
    let parsed = null;
    if (coordination.code === 0) {
      try {
        parsed = JSON.parse(coordination.stdout);
      } catch {
        // refused below
      }
    }
    if (!parsed) throw refusal(`gate coordination failed (exit ${coordination.code}): ${coordination.stderr.trim()}`, REPEAT);
    return parsed;
  };
  const state = readState ? await readState({ repo, pr }) : await stateFromChild();
  if (state.currentHeadSha !== headSha) {
    throw refusal(`GitHub head ${state.currentHeadSha} differs from the pushed head ${headSha}`, RERUN);
  }

  const pushed = { headSha, preMergeHead, pushed: true, preApprovalGate: state.preApprovalGate };
  if (state.preApprovalGate?.currentHeadClean !== true) {
    return { ok: true, action: "coordinator_required", reason: "verdict_not_current", ...pushed };
  }
  let gateEvidence;
  try {
    gateEvidence = await reconcile({ repo, pr }, { runChild: child });
  } catch (error) {
    gateEvidence = { error: (error as Error).message };
  }
  return { ok: true, action: "verdict_current", ...pushed, gateEvidence };
}

interface Args extends OutputOptions {
  repo?: string;
  pr?: string;
  // `ok: boolean`: check-refusal-recovery counts a type that spells the literal as a refusal site.
  refusal?: { ok: boolean; error: string; recovery: string };
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  // A state-changing command: `--silent=<value>` is refused.
  silent: { ...COMMAND_OPTIONS.silent, inline: "refuse" },
  repo: { type: "string" },
  pr: { type: "string" },
};

// An argument error prints the refusal payload on stdout, so the operation returns it.
function parse(argv: string[]): Args {
  try {
    return parseCommandArgs<Args>(argv, OPTIONS, null, { positionalLabel: null, flagPattern: /^--/u });
  } catch (error) {
    return { refusal: { ok: false, error: (error as Error).message, recovery: FIX_ARGS } };
  }
}

const SHELL: CommandShell<Args, object, Seams> = {
  usage: `${USAGE}\n`,
  parse,
  strictPaths: false,
  operate: ({ refusal: refused, repo, pr }, { env, cwd, runChild, resolve, reconcile }) =>
    refused ?? refreshPrBase({ repo, pr }, { cwd, env: gitEnvNoDirOverrides(env), runChild, resolve, reconcile }),
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
