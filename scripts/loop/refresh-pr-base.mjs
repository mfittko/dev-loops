#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";

import { isDirectCliRun } from "../_core-helpers.mjs";
import { parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { reconcileGateEvidenceStatus } from "../github/reconcile-gate-evidence-status.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { resolvePrConflicts } from "./resolve-pr-conflicts.mjs";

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

const GATE_COORDINATION_SCRIPT = fileURLToPath(new URL("./detect-pr-gate-coordination-state.mjs", import.meta.url));
const CHILD_TIMEOUT_MS = 120_000;
const GATE_COORDINATION_TIMEOUT_MS = 300_000;

const RERUN = "run the script again";
const FIX_ARGS = "fix the arguments and run the script again";
const REPEAT = `${RERUN}; when the same refusal repeats, dispatch a coordinator`;
const LOCAL_STATE = "dispatch a coordinator for the lane; its base refresh handles the local state";

const refusal = (error, recovery) => Object.assign(new Error(error), { recovery });

/** The command's operation: resolves with the payload the command prints, refusals included. */
export async function refreshPrBase({ repo, pr } = {}, {
  cwd = process.cwd(),
  env = gitEnvNoDirOverrides(),
  runChild = defaultRunChild,
  resolve = resolvePrConflicts,
  reconcile = reconcileGateEvidenceStatus,
} = {}) {
  let target;
  try {
    const { owner, name } = parseRepoSlug(repo);
    target = { repo: `${owner}/${name}`, pr: parsePrNumber(String(pr)) };
  } catch (error) {
    return { ok: false, error: error.message, recovery: FIX_ARGS };
  }
  try {
    return await runBaseRefresh(target, { cwd, env, runChild, resolve, reconcile });
  } catch (error) {
    return { ok: false, error: error.message, recovery: error.recovery ?? REPEAT };
  }
}

async function runBaseRefresh({ repo, pr }, { cwd, env, runChild, resolve, reconcile }) {
  // The children of this script and of reconcile get the lane cwd and a timeout.
  // The children of resolvePrConflicts keep the bounds of resolve-pr-conflicts.mjs.
  const child = (command, args, childEnv = env, stdinText, options) =>
    runChild(command, args, childEnv, stdinText, { cwd, timeoutMs: CHILD_TIMEOUT_MS, ...options })
      .catch((error) => ({ code: null, stdout: "", stderr: error.message }));
  const read = async (command, args) => {
    const result = await child(command, args);
    if (result.code !== 0) throw refusal(`${command} ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`, REPEAT);
    return result.stdout.trim();
  };

  const view = JSON.parse(await read("gh", ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,headRefName,baseRefName,isCrossRepository,state"]));
  if (view.state !== "OPEN") {
    const recovery = {
      CLOSED: `operator: reopen the PR and ${RERUN}, or stop`,
      MERGED: "stop: a merged PR needs no base refresh",
    }[view.state] ?? REPEAT;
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
    const head = await read("git", ["rev-parse", "HEAD"]);
    if (head !== preMergeHead) throw refusal(`the resolver failed and left HEAD at ${head}: ${error.message}`, LOCAL_STATE);
    return { ...notPushed, reason: "resolver_error", error: error.message, conflictFiles: error.conflictFiles };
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
  const coordination = await child(
    process.execPath,
    [GATE_COORDINATION_SCRIPT, "--repo", repo, "--pr", String(pr)],
    env,
    undefined,
    { timeoutMs: GATE_COORDINATION_TIMEOUT_MS },
  );
  let state = null;
  if (coordination.code === 0) {
    try {
      state = JSON.parse(coordination.stdout);
    } catch {
      // refused below
    }
  }
  if (!state) throw refusal(`gate coordination failed (exit ${coordination.code}): ${coordination.stderr.trim()}`, REPEAT);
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
    gateEvidence = { error: error.message };
  }
  return { ok: true, action: "verdict_current", ...pushed, gateEvidence };
}

export async function runCli(argv, {
  stdout = process.stdout,
  stderr = process.stderr,
  ...deps
} = {}) {
  let jq;
  let silent;
  let fields;
  const print = (payload) => emitResult(payload, { jq, silent, fields, stdout, stderr });
  let options;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { help: { type: "boolean", short: "h" }, repo: { type: "string" }, pr: { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    });
    ({ jq, silent, fields } = values);
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const outputError = preflightFieldsSpec(fields, { jq, silent, stderr })
      ?? preflightJqFilter(jq, { stderr });
    if (outputError !== undefined) return outputError;
    const repo = values.repo?.trim() ?? "";
    parseRepoSlug(repo);
    options = { repo, pr: parsePrNumber(values.pr) };
  } catch (error) {
    return print({ ok: false, error: error.message, recovery: FIX_ARGS });
  }
  return print(await refreshPrBase(options, deps));
}

if (isDirectCliRun(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
