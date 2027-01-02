#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildParseError } from "../_core-helpers.mts";
import { parseCommandArgs, runChild } from "../_cli-primitives.mts";
import { validatePlanFile } from "./_plan-file-validator.mts";
import { gitEnvNoDirOverrides } from "../loop/_repo-root-resolver.mts";
import { ACTION_SHELL, REFINE_OPTIONS, extractSection, isDirectCliRun, type RefineOptions } from "./_refine-helpers.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { PLAN_FILE_REFINEMENT_SECTIONS } from "@dev-loops/core/loop/plan-file-intake-contract";
import { SIZE_ESTIMATE_HEADING } from "@dev-loops/core/loop/plan-file-refine-contract";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveBaseBranch } from "../lib/git-delta.mts";
import {
  evaluatePromoteEligibility,
  buildPromotionPrBody,
  readLinkedPrNumber,
  writeLinkedPrNumber,
  PLAN_FILE_PROMOTE_ACTION,
} from "@dev-loops/core/loop/plan-file-promote-contract";
import { JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  promote-plan.mjs --plan-file <path> [--base <branch>] [--branch <name>] [--json]
PR-FIRST promotion of a refined plan file. When the plan is in P3's ready
state (plan_refined_ready_for_promotion), commit the plan doc to a branch and
open EXACTLY ONE draft PR via the canonical create-pr.mjs wrapper. NO GitHub
issue is ever created: the committed plan doc is the spec-of-record and the PR
body links it and carries the full Acceptance criteria + Definition of done.
The PR number is written back into the plan doc's front-matter (prNumber:),
forming the bidirectional plan<->PR link. The opened draft PR enters the
existing loop unchanged via \`loop startup --pr <n>\`.

Fail-closed: unless the plan is in the ready state this makes ZERO GitHub
mutation and exits 1. Idempotent: a plan already linked to a PR (prNumber in
front-matter) opens nothing and reports the existing PR.

Required:
  --plan-file <path>  Path to the refined plan file to promote
Optional:
  --base <branch>     Base branch for the PR (default: resolved via
                       resolveBaseBranch — .devloops workflow.baseBranch when
                       configured, else the repo's auto-detected default branch)
  --branch <name>     Branch name to commit the plan on (default: derived from the plan path)
  --json              Machine-readable JSON output
  --help              Show this help

${JQ_OUTPUT_USAGE}
(--jq/--silent only apply together with --json; the default text output is unaffected.)

Exit codes:
  0  Promotion succeeded (or idempotent no-op for an already-linked plan)
  1  Argument error, config load failure, or fail-closed (plan not ready / git / PR-create failure); no issue ever created
  2  Invalid --jq filter`.trim();

const OPTIONS: Record<string, OptionSpec> = { ...REFINE_OPTIONS, "plan-file": { type: "string" }, base: { type: "string" }, branch: { type: "string" } };

/** `planFile` is set unless `help` is. */
interface Args extends RefineOptions {
  planFile: string;
  base?: string;
  branch?: string;
}

interface Result {
  ok: boolean;
  reason?: string;
  detail?: string | null;
  planFileIntakeState?: string | null;
  action?: string;
  planFile?: string;
  planDocPath?: string;
  branch?: string;
  prNumber?: number | null;
  recovery?: string;
  /** The recovery is the one of `pr create`, with the plan->PR link step. */
  createRecovery?: boolean;
}

interface Seams {
  runChildFn?: typeof runChild;
}

export function parsePromotePlanCliArgs(argv: string[]): Args {
  const parseError = buildParseError(USAGE);
  // base stays undefined (not a literal "main") when --base is omitted: the
  // operation resolves the real default via resolveBaseBranch once repoRoot is
  // known, so a configured workflow.baseBranch or a non-main auto-detected
  // default both land correctly instead of a hardcoded "main" guess.
  const options = parseCommandArgs<Args>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (typeof options.planFile !== "string" || options.planFile.trim().length === 0) {
    throw parseError("promote-plan requires --plan-file <path>");
  }
  return options;
}

/** Resolve a path through realpath, falling back to the input when it cannot. */
function safeRealpath(p: string) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Derive a stable branch name from the plan-doc path when --branch is absent. */
function defaultBranchName(planPath: string) {
  const base = path.basename(planPath).replace(/\.[^.]+$/u, "");
  const slug = base.replace(/[^a-zA-Z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").toLowerCase() || "plan";
  return `promote-plan/${slug}`;
}

/**
 * Parse the PR number from `gh pr create` stdout, which prints the PR URL.
 * Only the `/pull/<n>` form is trusted; anything else fails closed via the
 * caller's `pr_number_unparseable` path rather than guessing from a trailing
 * number (which could mis-bind an unrelated PR from stdout noise).
 */
function parsePrNumberFromGhOutput(text: string) {
  const match = /\/pull\/(\d+)\b/u.exec(String(text ?? ""));
  return match ? Number.parseInt(match[1], 10) : null;
}

async function operate(options: Args, { runChildFn = runChild, env: callerEnv }: CommandContext & Seams): Promise<Result> {
  // Every git and create-pr child acts on the checkout of cwd, never on an inherited repository.
  const env = gitEnvNoDirOverrides(callerEnv);
  const planPath = path.resolve(options.planFile);
  const markdownText = await readFile(planPath, "utf8");

  // Compute the section-presence facts with the P1 surfaces and read the
  // existing plan->PR link from front-matter, then hand them to the pure
  // eligibility decision. The decision owns the ready-state gate; this script
  // owns all I/O (git + create-pr + write-back).
  const [acHeading, dodHeading] = PLAN_FILE_REFINEMENT_SECTIONS;
  const existingPrNumber = readLinkedPrNumber(markdownText);
  const decision = evaluatePromoteEligibility({
    baseSectionsValid: validatePlanFile(markdownText).ok,
    hasAcceptanceCriteria: Boolean(extractSection(markdownText, acHeading)),
    hasDefinitionOfDone: Boolean(extractSection(markdownText, dodHeading)),
    existingPrNumber,
  // The core contract types its input from the defaults, so the cast names the whole object.
  } as Parameters<typeof evaluatePromoteEligibility>[0]);

  if (!decision.ok) {
    // Fail closed: no git, no gh, no issue — surface the reason and stop.
    return { ok: false, reason: decision.reason, planFileIntakeState: decision.planFileIntakeState ?? null };
  }

  // Idempotent no-op: plan already linked to a PR. Open nothing, report it.
  if (decision.action === PLAN_FILE_PROMOTE_ACTION.ALREADY_PROMOTED) {
    return {
      ok: true,
      action: PLAN_FILE_PROMOTE_ACTION.ALREADY_PROMOTED,
      planFile: planPath,
      prNumber: decision.existingPrNumber,
    };
  }

  // --- Promote path: commit the plan doc, open exactly one draft PR. ---
  const repoRoot = (await runChildFn("git", ["rev-parse", "--show-toplevel"], env)).stdout.trim();
  // No explicit --base: resolve the effective base branch now that repoRoot is
  // known (config-wins-else-auto-detect; unset config auto-detects exactly as
  // the prior hardcoded "main" default did in a main-default repo).
  let effectiveBase = options.base;
  // Before the first write, with or without --base.
  const { config } = await loadDevLoopConfigStrict({ repoRoot });
  if (effectiveBase === undefined) {
    // The core signature names no `env`, but the resolver reads it.
    effectiveBase = resolveBaseBranch(config, { cwd: repoRoot, env } as { cwd: string });
  }
  // Normalize both sides through realpath so a /var -> /private/var (or similar)
  // symlink between the resolved plan path and git's toplevel does not yield a
  // spurious `../..` relative path.
  const realRoot = repoRoot ? safeRealpath(repoRoot) : null;
  // Normalize to POSIX separators so the repo-relative path is identical on
  // Windows and stays linkable in the commit messages and PR body.
  const planDocRelPath = (realRoot ? path.relative(realRoot, safeRealpath(planPath)) : path.basename(planPath))
    .split(path.sep)
    .join("/");
  const acceptanceCriteria = extractSection(markdownText, acHeading);
  const definitionOfDone = extractSection(markdownText, dodHeading);
  // Optional: a refined plan carries a `## Size estimate`
  // section (see plan-file-refine-contract.mts); carrying it into the PR body
  // keeps the review-load estimate with the PR. A plan without the section (older/hand-authored)
  // still promotes — buildPromotionPrBody treats this as optional.
  const sizeEstimate = extractSection(markdownText, SIZE_ESTIMATE_HEADING);
  const prBody = buildPromotionPrBody({
    planDocPath: planDocRelPath,
    acceptanceCriteria,
    definitionOfDone,
    sizeEstimate,
  });

  const branch = options.branch && options.branch.trim().length > 0
    ? options.branch.trim()
    : defaultBranchName(planPath);

  const fail = (reason: string, detail: string) => ({ ok: false, reason, detail: detail ?? null, planFile: planPath });

  // Non-destructive branch selection: reuse an existing branch (never `-B`,
  // which resets the ref and would discard unrelated commits on a same-named
  // branch), else create it. Keeps reruns idempotent without rewriting history.
  const branchExists =
    (await runChildFn("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], env)).code === 0;
  const checkout = await runChildFn(
    "git",
    ["checkout", ...(branchExists ? [branch] : ["-b", branch])],
    env,
  );
  if (checkout.code !== 0) {
    return fail("git_checkout_failed", checkout.stderr.trim());
  }

  // Stage and commit the plan doc as the spec-of-record. The commit is made
  // re-runnable: if a prior partial run already committed the plan (plan at
  // HEAD, no PR), there is nothing to stage, so we skip the commit instead of
  // failing `git_commit_failed` and continue on to push + pr-create. This lets
  // a partial state (plan committed, no prNumber) recover on a plain re-run.
  const add = await runChildFn("git", ["add", "--", planPath], env);
  if (add.code !== 0) {
    return fail("git_add_failed", add.stderr.trim());
  }
  // `git diff --cached --quiet` exits 0 when the index matches HEAD (nothing to
  // commit), 1 when there are staged changes, and >1 (e.g. 128) on a real git
  // error. Treat the codes explicitly: only 1 means "commit"; an error code must
  // fail closed rather than be misread as staged (which would attempt a commit
  // and surface a misleading git_commit_failed).
  const diff = await runChildFn("git", ["diff", "--cached", "--quiet"], env);
  if (diff.code !== 0 && diff.code !== 1) {
    return fail("git_diff_failed", `git diff --cached --quiet exited ${diff.code}${diff.stderr.trim() ? `: ${diff.stderr.trim()}` : ""}`);
  }
  const hasStaged = diff.code === 1;
  if (hasStaged) {
    const commit = await runChildFn(
      "git",
      ["commit", "-m", `docs(plan): promote ${planDocRelPath}`],
      env,
    );
    if (commit.code !== 0) {
      return fail("git_commit_failed", commit.stderr.trim());
    }
  }

  // Push the head branch to the remote BEFORE opening the PR. A fresh local
  // branch absent on the remote makes `gh pr create --head <branch>` fail, which
  // would commit the plan but open no PR — the unrecoverable partial state this
  // fix targets. Pushing first guarantees the head ref exists for gh.
  const push = await runChildFn("git", ["push", "-u", "origin", branch], env);
  if (push.code !== 0) {
    return fail("git_push_failed", push.stderr.trim() || push.stdout.trim());
  }

  // Open EXACTLY ONE draft PR via the canonical wrapper (never raw gh).
  // create-pr.mjs injects --draft and --assignee @me; the PR body is passed via
  // --body so it links the plan doc and carries the full AC + DoD.
  const prCreate = await runChildFn(
    process.execPath,
    [
      fileURLToPath(new URL("../github/create-pr.mts", import.meta.url)),
      "--base", effectiveBase!,
      "--head", branch,
      "--title", `Promote plan: ${planDocRelPath}`,
      "--body", prBody,
    ],
    env,
  );
  if (prCreate.code !== 0) {
    // No PR was opened, but the plan is committed and the branch is pushed —
    // a recoverable partial state. Mirror the post-PR-open recovery hints: keep
    // it fail-closed (exit 1, reason pr_create_failed) while telling the
    // operator that a plain re-run recovers, since the commit step is
    // idempotent (skips when nothing is staged) and the push is idempotent too.
    const detail = prCreate.stderr.trim() || prCreate.stdout.trim();
    const failed = { ok: false, reason: "pr_create_failed", detail: detail || null, planFile: planPath, branch };
    // A refusal of `pr create` with its own recovery wins: after a partial create a re-run is refused.
    let refusal: { error?: string; recovery?: string } | null = null;
    try { refusal = JSON.parse(prCreate.stderr.trim().split("\n").at(-1) ?? ""); } catch { /* not a JSON refusal */ }
    if (refusal?.recovery) {
      const opened = /^PR #(\d+) was created/u.exec(refusal.error ?? "")?.[1];
      const n = opened ?? "<n>";
      const link = `add "prNumber: ${n}" to the front-matter of ${planDocRelPath} and run: git add -- "${planDocRelPath}" && git commit -m "docs(plan): link to PR #${n}" && git push origin ${branch}.`;
      return {
        ...failed,
        createRecovery: true,
        ...(opened && { prNumber: Number(opened) }),
        recovery: `${refusal.recovery} ${opened ? "Then" : `If a pull request exists for ${branch},`} ${link}`,
      };
    }
    return {
      ...failed,
      recovery: `gh pr create failed, so no PR was opened, but the plan is committed and branch ${branch} is pushed. Re-run promote-plan to recover: the commit step is idempotent (skips when nothing is staged) and the push is idempotent, so a clean re-run will retry opening the PR.`,
    };
  }
  const prNumber = parsePrNumberFromGhOutput(prCreate.stdout);
  if (prNumber === null || !Number.isInteger(prNumber) || prNumber <= 0) {
    // create-pr returned success, so the draft PR IS open — this is a
    // post-mutation failure, not a clean fail-closed. Surface a recovery hint
    // (the PR number could not be parsed from gh's output) referencing the head
    // branch so the operator can find the open PR and link it manually.
    return {
      ok: false,
      reason: "pr_number_unparseable",
      detail: prCreate.stdout.trim() || null,
      planFile: planPath,
      branch,
      recovery: `A draft PR was opened on branch ${branch} but its number could not be parsed from gh output. Run: gh pr list --head "${branch}" --json number,url. Then add "prNumber: <n>" to the front-matter of ${planDocRelPath}. Then run: git add -- "${planDocRelPath}" && git commit -m "docs(plan): link to PR #<n>" && git push origin ${branch}.`,
    };
  }

  // Write the PR number back into the plan's front-matter (the plan->PR link),
  // then commit the link so the committed plan doc records its PR. The PR is
  // ALREADY open here, so a write-back failure is NOT a clean fail-closed: the
  // tracker artifact exists. Surface it with the open PR number and a recovery
  // hint instead of reporting success — otherwise the uncommitted link leaves a
  // partial state that defeats idempotency (a re-run sees no prNumber, re-enters
  // promote, and gh rejects the already-open head).
  const failAfterPrOpen = (reason: string, detail: string, recovery: string) => ({
    ok: false,
    reason,
    detail: detail ?? null,
    planFile: planPath,
    branch,
    prNumber,
    recovery,
  });
  const linkCommitRecovery = `PR #${prNumber} is open but the plan->PR link commit failed. ${planDocRelPath} now carries prNumber: ${prNumber} in its front-matter; record the link with: git add -- "${planDocRelPath}" && git commit -m "docs(plan): link to PR #${prNumber}" && git push origin ${branch}.`;
  const linkedMarkdown = writeLinkedPrNumber(markdownText, prNumber);
  await writeFile(planPath, linkedMarkdown, "utf8");
  const linkAdd = await runChildFn("git", ["add", "--", planPath], env);
  if (linkAdd.code !== 0) {
    return failAfterPrOpen("git_link_add_failed", linkAdd.stderr.trim(), linkCommitRecovery);
  }
  const linkCommit = await runChildFn(
    "git",
    ["commit", "-m", `docs(plan): link ${planDocRelPath} to PR #${prNumber}`],
    env,
  );
  if (linkCommit.code !== 0) {
    return failAfterPrOpen("git_link_commit_failed", linkCommit.stderr.trim(), linkCommitRecovery);
  }
  const linkPush = await runChildFn("git", ["push", "origin", branch], env);
  if (linkPush.code !== 0) {
    return failAfterPrOpen(
      "git_link_push_failed",
      linkPush.stderr.trim() || linkPush.stdout.trim(),
      `PR #${prNumber} is open and the plan->PR link is committed locally on ${branch}, but pushing it failed. Push it with: git push origin "${branch}".`,
    );
  }

  return {
    ok: true,
    action: PLAN_FILE_PROMOTE_ACTION.PROMOTE,
    planFile: planPath,
    planDocPath: planDocRelPath,
    branch,
    prNumber,
  };
}

/** The text lines of a result; `branch` and `prNumber` follow from the refusal that returned it. */
function textLines(result: Result) {
  const { reason, detail, branch, prNumber, planFile, action } = result;
  if (result.ok) {
    return action === PLAN_FILE_PROMOTE_ACTION.ALREADY_PROMOTED
      ? ["promote-plan: PASS (already promoted)", `  plan: ${planFile}`, `  pr: #${prNumber} (existing; opened nothing)`]
      : ["promote-plan: PASS", `  plan: ${planFile}`, `  branch: ${branch}`, `  pr: #${prNumber} (draft; no issue created)`];
  }
  if (reason === "pr_number_unparseable") {
    return [`promote-plan: FAIL (${reason})`, `  branch: ${branch} (a draft PR is open; its number could not be parsed — recover via 'gh pr list --head "${branch}"')`];
  }
  const lines = [`promote-plan: FAIL (${reason})${detail ? `: ${detail}` : ""}`];
  if (result.createRecovery) lines.push(`  branch: ${branch} (committed and pushed)`, `  recovery: ${result.recovery}`);
  else if (reason === "pr_create_failed") lines.push(`  branch: ${branch} (committed and pushed; no PR opened — re-run promote-plan to recover, it is idempotent and will retry opening the PR)`);
  if (prNumber) lines.push(`  pr: #${prNumber} (open; plan->PR link not recorded — recover manually)`);
  return lines;
}

const SHELL: CommandShell<Args, Result, Seams> = {
  ...ACTION_SHELL,
  usage: `${USAGE}\n`,
  parse: parsePromotePlanCliArgs,
  operate,
  render: (result, options) => (options.json ? undefined : `${textLines(result).join("\n")}\n`),
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
